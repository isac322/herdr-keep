---
name: herdr-keep-real-gui-qa
description: >-
  Run isolated Linux Xvfb real-GUI QA for herdr-keep with herdr-app, herdr-core,
  herdr-keepd, mock agents, SSH peer tunnels, UI Bridge, xdotool, and screenshots.
---

# herdr-keep Isolated Real-GUI QA

Run real `herdr-app`, `herdr-core` (`hc`), `herdr-keepd`, and mock agent CLIs inside an Xvfb + Vulkan (`lavapipe`) Docker container. Container assets live in [scripts/](scripts/): `Dockerfile`, `build-qa-keepd-linux.sh`, `qa-helper.sh`, `mock-agent.py`.

## 1. Build QA Image & Bridge-Enabled Linux Daemon

```bash
docker build -t herdr-keep-qa:latest .agents/skills/herdr-keep-real-gui-qa/scripts
# Override upstream versions when testing newer releases:
docker build --build-arg HERDR_APP_VERSION=0.1.21 --build-arg HERDR_CORE_VERSION=0.1.23 \
  -t herdr-keep-qa:latest .agents/skills/herdr-keep-real-gui-qa/scripts
# Required for UI Bridge (`wait-ui` / `qa-helper ui`), since the baked release binary omits `ui-bridge`:
# Run inside a Linux container or on a Linux host (blocked on macOS to avoid Mach-O Exec format error),
# or bind-mount a Linux RC binary into /tmp/herdr-keepd-rc:ro with -e QA_KEEPD_BIN=/tmp/herdr-keepd-rc:
.agents/skills/herdr-keep-real-gui-qa/scripts/build-qa-keepd-linux.sh
```

Container `/usr/local/bin/herdr-keepd` resolves `$QA_KEEPD_BIN`, then `/repo/server/target/qa-linux/herdr-keepd`, then the baked binary (`/usr/local/lib/qa/herdr-keepd.baked`).

## 2. Boot & Install Inside Container

```bash
docker run -d --name herdr-keep-qa-1 --rm -it -v "$PWD:/repo:ro" herdr-keep-qa:latest sleep infinity
docker exec herdr-keep-qa-1 bash -lc '
  qa-helper init-repos && qa-helper preseed-welcome && qa-helper start-core &&
  HERDR_KEEP_UI_BRIDGE=1 qa-helper install-keep --activate --qa-bridge &&
  qa-helper start-x11 && qa-helper start-app && qa-helper wait-ui 20
'
```

- `scripts/install.py` takes `--app-home <dir>` (not `--home`) and automatically runs `herdr-app check` across all **24** mods when `herdr-app` is on `PATH`. Switch a running window manually with `herdr-app do layout.switch --name keep` (not `layout.use`).
- Refresh JS/TS mods without full reinstall: run `bun run build` on host, then `python3 /repo/scripts/install.py --app-home "$HOME/.config/herdr-app" --no-native --no-restart-daemon --reset-layout-state --activate --qa-bridge`.
- Never write runtime state or screenshots under `/repo` (`:ro`).

## 3. Multi-Machine SSH Peer QA Setup

```bash
docker network create herdr-qa-net
docker run -d --name qa-peer --network herdr-qa-net --rm -it herdr-keep-qa:latest sleep infinity
docker exec qa-peer bash -lc 'sudo qa-helper start-sshd && qa-helper init-repos && qa-helper start-core'
docker exec herdr-keep-qa-1 hc machine add qa@qa-peer --name qa-peer
```

Test both peer states (`herdr-keepd --daemon-only` installed vs missing `not_installed`).

## 4. UI Bridge, Real Input & Visual Inspection

- **Double opt-in UI Bridge** (`install.py --qa-bridge` + `herdr-keepd` with `ui-bridge` feature and `--ui-bridge` / `HERDR_KEEP_UI_BRIDGE=1`; `qa-helper ui` fails fast if binary lacks `ui` subcommand):
  ```bash
  docker exec herdr-keep-qa-1 qa-helper ui instances
  docker exec herdr-keep-qa-1 qa-helper ui snapshot --instance keep-header
  docker exec herdr-keep-qa-1 qa-helper ui query --role button
  docker exec herdr-keep-qa-1 qa-helper ui act --instance keep-header --id hdr-panel-toggle --action click
  ```
  Pass `--allow-confirm` / `--reveal-hover` for guarded or hover-revealed controls.
- **Anti-circularity**: Pair `qa-helper ui act` with real `xdotool key`/`type`, `herdr-app do ...` (e.g. `mod.open --id keep-settings`, `tab.close --id <tab> --confirmed true`), and `qa-helper shot /tmp/out.png` (inspect host PNG via `read_file`; capture UI tree delta with `qa-helper diff`). `qa-helper start-x11` starts `openbox` (`_NET_ACTIVE_WINDOW` required for `xdotool getactivewindow`); ignore bare-Xvfb `Found no xinput mouse pointers` warnings and drive clicks via `qa-helper ui act`.
- **Mock agents** (`codex`, `claude`, `omp`, `omo`, `agy` -> `mock-agent.py`): interactive `work`, `block-perm`, `block-question`, `done`, `idle`, `clear`, `title <text>`, `sleep <secs>`, `exit`, `crash`, or scripted `MOCK_AGENT_SCRIPT="work;block-perm;done;exit"`.
- **Visual matrix**: Verify `640x680x24` vs `1280x800x24` (`QA_SCREEN`), shell return on agent exit, single `keep-dormant` bar on unload/settle, dark & light themes, and EN & KO truncation.

## 5. Mandatory Cleanup

```bash
docker rm -f herdr-keep-qa-1 qa-peer 2>/dev/null || true
docker network rm herdr-qa-net 2>/dev/null || true
```
