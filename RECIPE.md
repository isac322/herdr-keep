# herdr-keep

A multi-machine agent workspace layout and dark/light theme pair for Herdr (`0.1.17+`), backed by `herdr-keepd`, a Rust SQLite WAL sidecar daemon and SSH hub that persists projects and threads, monitors git/PR status, idles/unloads settled sessions, and aggregates 1 local host plus any number of remote `herdr-core` machines over one schema-versioned WebSocket (`KeepClient`).

---

## Agent Installation Instructions

Read this section completely before touching any files in `~/.config/herdr-app`.

> **CRITICAL — Do NOT raw-copy `mods/keep-*/` folders manually.**
> Inside this repository, each `mods/keep-*/` folder contains `main.ts`, plus `link.ts` for a terminal link handler (`keep-files`), (built to JS in `dist/` via `bun run build`, or prebuilt in release tarballs). Shared modules (`src/keep_core.ts`, `src/keep_ui_sdk.ts`, `src/keep_ui.ts`, `src/keep_client.ts`, `src/keep_schema_version.ts`, `src/keep_i18n.ts`, `src/keep_folder_browser.ts`, `src/keep_links.ts`), `mod.json` manifests, and icons live outside `mods/` and are assembled atomically by `scripts/install.py`. Dev/QA builds also support an opt-in UI bridge (`src/keep_ui_bridge.ts` via `install.py --qa-bridge` + `herdr-keepd --ui-bridge` / `HERDR_KEEP_UI_BRIDGE=1`), which is excluded from release builds and tarballs.

### 1. Security & Disclosure (Tell the User First per `AGENTS.md`)

Before installing, inform the user that `herdr-keep`:
- **Downloads a prebuilt binary from GitHub Releases** (`https://github.com/isac322/herdr-keep/releases`), verifying it against `SHA256SUMS.txt` and `herdr-keepd version --json` (falls back to local `cargo build --release` if Rust is installed, or POSIX shell hook script `bin/herdr-hook-json.sh`).
- **Runs a local sidecar daemon (`herdr-keepd`)** listening on `ws://127.0.0.1:<port>/ws` (protected by a per-boot 256-bit hex token in `0600` `~/.local/state/herdr-keepd/<session>/ws.json`) and `~/.local/state/herdr-keepd/<session>/daemon.sock`.
- **Connects over SSH to registered Herdr remotes**: for every reachable machine in `hc machine ls`, local `herdr-keepd` spawns `ssh -T -o BatchMode=yes <target> ... herdr-keepd connect` (or the machine's `via` command) to sync remote state simultaneously alongside local workspaces.
- **Executes external tools & installs session hooks**: runs `hc`, `git`, and `gh` (worktrees, diffs, open PR status); writes `~/.config/herdr-app/agent-hooks/claude-plugin`, updates `programs.json` for `claude`/`antigravity`/`codex`/`omp`/`omo` and `~/.gemini/config/hooks.json` (only if that file already exists).
- **Tracks the pull requests each thread pushes, without touching your git or shell config**: `herdr-keepd` watches each repository's remote-tracking reflogs (`.git/logs/refs/remotes/`). Git writes an `update by push` entry there when you push to a named remote whose fetch refspec maps the branch to a tracking ref and reflogs are on (`core.logAllRefUpdates`, the default in non-bare repositories); a push to a bare URL leaves no trace and is not tracked. The push goes to the tab whose terminal ran `git push` / `gh pr create` at that moment, else the tab working in the worktree whose `HEAD` is the pushed commit, else the one busy tab in that repository; anything ambiguous is credited to nobody. Claude Code and Codex started from Herdr or by Keep also get a `pre-push` hook through their own environment (`GIT_CONFIG_*`, git 2.54+, file `~/.config/herdr-app/git/herdr-keep.gitconfig`; Claude through its `SessionStart` hook, Codex through `-c shell_environment_policy.set`, which replaces any `GIT_CONFIG_*` already in Codex's shell), which names the exact terminal even for a worktree no tab is in. When every tracked PR is merged or closed, the idle thread settles once; resuming it afterwards keeps it open, unless a closed PR is reopened and then merged or closed again, or the thread pushes new work that finishes. The sidebar row, header and details panel show these PRs (open ones first, then pushes still waiting for a PR, then finished ones); a thread its PRs settled shows which ones did it. A PR on the checked-out branch that the thread did not push shows dimmed and never settles it. A push from outside Herdr into a worktree a tab is working in counts as that tab's push. `scripts/install.py --git-hooks off` removes the hook file and the Codex override. Upgrading removes an `include.path` line v0.1.15 added to your global git config (or tells you to remove it when that config is a symlink).
- **Keeps existing configuration non-destructive**: keyboard shortcuts are merged ONLY under `"layout:keep"` in `keys.json`, previous `keys.json` and `programs.json` values are backed up in `~/.config/herdr-app/.herdr-keep-install.json` for clean restore on uninstall, and `Ctrl+Shift+L` switches back to your prior layout at any time.

### 2. Installing on the Client (`herdr-app` Host)

Wait for user confirmation after presenting step 1, then run the appropriate installer:

- **Standard install (macOS or Linux, no Nix or Rust required):**
  ```bash
  tmp=$(mktemp -d)
  curl -fsSL https://github.com/isac322/herdr-keep/releases/latest/download/herdr-keep-client.tar.gz | tar -xz -C "$tmp"
  python3 "$tmp/herdr-keep/scripts/install.py" --reset-layout-state --activate --start-daemon
  rm -rf "$tmp"
  ```
- **Windows PowerShell (`x86_64`, best-effort / lower maintenance priority):**
  ```powershell
  $tmp = New-Item -ItemType Directory -Path ([IO.Path]::Combine([IO.Path]::GetTempPath(), "herdr-keep-" + [Guid]::NewGuid()))
  Invoke-WebRequest -Uri https://github.com/isac322/herdr-keep/releases/latest/download/herdr-keep-client.tar.gz -OutFile "$tmp\client.tar.gz"
  tar -xzf "$tmp\client.tar.gz" -C "$tmp"
  python "$tmp\herdr-keep\scripts\install.py" --reset-layout-state --activate --start-daemon
  Remove-Item -Recurse -Force $tmp
  ```
- **Nix Flake install (when the user uses Nix):**
  ```bash
  nix profile add github:isac322/herdr-keep#herdr-keepd
  nix run github:isac322/herdr-keep#install-client -- --use-path-daemon --reset-layout-state --activate --start-daemon
  ```

*(Linux prebuilt `herdr-keepd` binaries are statically linked with `musl`, so they run directly on both `glibc` and `musl` distributions.)*

### 3. Multi-Machine Remote Servers (After Client Install)

When setting up the Herdr GUI client, check whether `hc` already knows about remote `herdr-core` servers:

1. Run `hc machine ls --json` to enumerate registered remote machines.
2. If any remote machines exist (excluding `unreachable` or `needs_login`), check each via its `target` (or `via` command) whether `herdr-keepd` is reachable in `$HOME/.nix-profile/bin:/etc/profiles/per-user/$USER/bin:$HOME/.local/bin:$HOME/.config/herdr-app/bin:$PATH`.
3. Present any remote machines missing `herdr-keepd` to the user and ask approval before installing remotely.
4. On each approved remote machine, run the `--daemon-only` install (`herdr-keepd` + agent hooks, without GUI mods):
   - **Standard remote host:**
     ```bash
     tmp=$(mktemp -d)
     curl -fsSL https://github.com/isac322/herdr-keep/releases/latest/download/herdr-keep-client.tar.gz | tar -xz -C "$tmp"
     python3 "$tmp/herdr-keep/scripts/install.py" --daemon-only --start-daemon
     rm -rf "$tmp"
     ```
   - **Nix remote host:**
     ```bash
     nix profile add github:isac322/herdr-keep#herdr-keepd
     nix run github:isac322/herdr-keep#install-client -- --daemon-only --use-path-daemon --start-daemon
     ```
5. Refresh/verify peers (`herdr-keepd status --json` on remotes, or trigger Refresh in Settings → Machines) and verify connected status.

### 4. Headless Server Only (`--daemon-only`)

If asked to install directly on a headless `herdr-core` server:
- Run the **Standard remote host** or **Nix remote host** `--daemon-only --start-daemon` commands above (or enable Home Manager module `inputs.herdr-keep.homeManagerModules.herdr-keepd` with `services.herdr-keepd.enable = true;`).
- Verify `herdr-keepd status --json` reports `"running": true`.

### 5. Uninstall

```bash
# If installing from release tarball or checkout:
python3 scripts/uninstall.py
# Or with Nix:
nix run github:isac322/herdr-keep#uninstall-client
```

---

## What you see

A full-window workspace laid out left-to-right into a collapsible sidebar and a main work column, styled in high-contrast dark (`keep`, `#08090b` canvas, `#0e1016` chrome, `#3b82f6` accent) and crisp light (`keep-light`, `#ffffff` canvas, `#f2f4f8` chrome, `#1d4ed8` accent):

- **Left `sidebar`** (`312px` default, `min: 252`, `max: 480`, `chrome` background):
  - Top **`side-head`** (`46px`, draggable titlebar region with macOS traffic light offset `[12, 17]`): sidebar collapse toggle plus previous/next thread controls and quick-filter actions.
  - Body **`threads-list`** (`keep-sidebar`): live search input, collapsible status shelves (**Working**, **Snoozed**, **Settled**, active/unread threads grouped by project across local + connected remote hosts with colored monograms or project favicons), and footer badges for **Pull Requests**, **Machines** (highlights attention dot on offline/login/schema/not-installed issues), **Archived**, and **Keybinds**.
- **Right `work` column** (`surface` background):
  - Top **`header`** (`46px`, `keep-header`): active thread title, project/machine/branch pills, pin/settle/snooze controls, reattach shortcut when detached, unified panel toggle (`hdr-panel-toggle`), and overflow actions (`hdr-more`).
  - Alert **`banner`** (`40px`, `keep-banner`, hidden unless triggered): shows `daemon.offline`, schema mismatch (`server_too_old` / `client_too_old`), remote `herdr-keepd` `not_installed` alerts (with **Refresh** and **Machines** buttons), or active-thread **Snoozed** / **Settled** / **Woke** banners.
  - Sub-agent bar **`sub-tabs`** (`34px`, `keep-subtabs`, hidden unless the focused thread has child agents or is viewing a sub-agent): pinned `Main` tab + horizontal scrollable child tabs showing status dot and inline distinct branch/cross-project context, hover-revealed `↗` detach and stop controls, overflow `+N` / step controls, and switching via native `terminal.show`.
  - Main **`work-body`** split row (`padding: 0`, `gap: 0`):
    - **`work-content`** stack (`active: "active-tab"`): switches between **`active-tab`** (hosting active terminal panes with `gap: 4`, `radius: 0`, `focus` border `1px` `accent`, hover `keep-pane` header `34px`, or **`keep-dormant`** placeholder when an idle/settled thread's PTY was unloaded cleanly) and **`project-home`** (**`keep-project-home`**, vertical-centered thread launcher + multi-machine project view).
    - Collapsible right **`panel`** (`436px` default, `min: 300`, `max: 840`, hidden by default): **`panel-head`** (`42px`) switching a stack between **`keep-diff`** (Changes), **`keep-files`**, and **`keep-details`**.

## How it behaves

- **Agent status colors**: `working` (`#38bdf8` dark / `#0369a1` light), `blocked` (`#f59e0b` dark / `#b45309` light), `done` (`#34d399` dark / `#047857` light), `idle` (`#868e9c` dark / `#6b7280` light), plus `unread` indicator when `lastTurn > seenTurn`.
- **Thread lifecycle**: Supports pinning, snoozing (with presets and automatic wake-up), settling (`workingHysteresisMs`), automatic unloading of idle settled/snoozed threads into `keep-dormant` resume cards, archiving, and worktree/storage cleanup policies.
- **Multi-machine sync & forwarding**: Every connected remote machine and the local machine appear together in the sidebar and project/thread selectors. UI RPCs route transparently to the owning daemon over SSH `herdr-keepd connect`, and all hosts stream live `state.patch` updates plus `sync.since` delta catch-up.
- **Terminal file links**: Ctrl/Cmd-clicking a file path in a terminal (`src/main.rs:12:5`, `./src/`, or `./lib.ts#L40` on `0.1.18+`) opens it in the **`keep-files`** panel, showing the panel if needed. A `:line` suffix scrolls the preview to that line and selects it (Herdr `0.1.18+` sends the line; `0.1.17` opens the file at the top). Links in remote terminals resolve against that terminal's cwd and read through the remote `herdr-keepd`. Unlined local links matching the curated non-text extension list (images, PDFs, archives, media, binaries) pass to the system opener; unlisted binary formats can show a preview error, and unsuffixed directories with a matching extension pass as well, while unlisted directories fall back to opening the folder in Files. Everything also passes when **Settings → Open terminal file links in the Files panel** is off. `keep-files/link.js` handles the clicks, and `layouts/keep.json` lists it under root `link_handlers`.
- **Shortcuts (`layout:keep` section in `keys.json`)**:
  - **macOS**: `cmd-b` toggle sidebar, `cmd-shift-n` new thread, `cmd-shift-o` new project, `cmd-shift-h` project home, `cmd-shift-,` settings, `cmd-shift-b` toggle panel, `cmd-shift-s` toggle settle, `cmd-shift-z` open snooze, `cmd-alt-p` toggle pin.
  - **Linux**: `alt-shift-b` toggle sidebar, `alt-shift-n` new thread, `alt-shift-o` new project, `alt-shift-h` project home, `alt-shift-,` settings, `alt-shift-i` toggle panel, `alt-shift-s` toggle settle, `alt-shift-z` open snooze, `alt-shift-p` toggle pin.
- **Command palette (herdr-app 0.1.18+)**: `keep-header`'s `mod.json` adds a **Keep** group to the herdr command palette (`New thread`, `New project`, `Settings`, `Pull requests`). Titles are English like the rest of the palette; Korean labels from `src/keep_i18n.ts` are search words, so typing `새 스레드` also finds them. herdr-app 0.1.17 ignores the field. These dialogs require an active, visible `keep-header` (including custom layouts with a running, shown Keep header); when opened without one, they issue zero daemon RPCs and prompt to recover in place (**Show Keep header** for a manually hidden header or inactive stack, **Open Settings → Look** when a `keep` layout option hides the header, or **Switch to Keep layout** from other layouts). Layout-scoped commands (`toggle_sidebar`, `toggle_panel`, thread actions) remain on `layout:keep` shortcuts until herdr supports scoping mod palette rows by layout.

## Built from

- **Layout & Themes**: `layouts/keep.json`, `themes/keep.json`, `themes/keep-light.json`, `manifest.json`.
- **Mods (24 total)**:
  - Embedded layout blocks: `keep-side-head`, `keep-sidebar`, `keep-header`, `keep-subtabs`, `keep-banner`, `keep-toast`, `keep-project-home` (`focusable: true`), `keep-dormant` (`focusable: true`), `keep-pane`, `keep-file-viewer` (`focusable: true`), `keep-panel-head`, `keep-diff`, `keep-files`, `keep-details`.
  - Popups/dialogs: `keep-snooze`, `keep-handoff`, `keep-project-filter`, `keep-context-menu`, `keep-file-picker`, `keep-new-thread`, `keep-new-project`, `keep-settings`, `keep-prs`, `keep-confirm`.
- **Shared TypeScript SDK & Localization**: `src/keep_client.ts` (`KeepClient` WS client, strict Frame-1 `hello`/`welcome` schema negotiation pinned to `CLIENT_SCHEMA_VERSION = 3`), `src/keep_ui_sdk.ts`, `src/keep_ui.ts`, `src/keep_core.ts`, `src/keep_i18n.ts` (EN/KO), `src/keep_folder_browser.ts`, `src/icons/` (plus QA-only `src/keep_ui_bridge.ts` excluded from release tarballs).
- **Sidecar Daemon & Hooks**: `server/` (`herdr-keepd` Rust binary, SQLite WAL `state.db`, `git_pr`/`fs_api`/`reconciler`/`scheduler`/`sessions` workers, `hub.rs` SSH peer manager), `agent-hooks/claude-plugin/`, `config/programs.keep.json`, `config/keys.{macos,linux}.json`, `bin/herdr-hook-json.sh`.

## Watch out

- Never copy `mods/keep-*` without building via `bun run build` and running `scripts/install.py` — mods depend on per-folder compiled copies of `keep_core.js`, `keep_ui.js`, `keep_file_stage.js`, `keep_client.js`, `keep_schema_version.js`, `keep_i18n.js`, `mod.json`, and `keep-sidebar/icons/` (`keep_ui_bridge.js` is copied only with `--qa-bridge`). Mods with `"linkHandler": true` in `manifest.json` (`keep-files`) also get `link.js` and `keep_links.js`.
- Requires **Herdr `0.1.17+`** (`Settings → Look` layout options `pane_gaps`, `pane_header`, `inactive_pane_dim`, and `terminal_padding` apply on **Herdr App `0.1.19+`**; on `0.1.17`–`0.1.18`, the layout loads normally and ignores `options`).
- On **Herdr `0.1.18+`**, while the window is hidden (`window().visible === false`), the sidebar's working-time tick and the Diff/Files folder-watch reloads pause and resume when the window shows; the daemon WebSocket, outbox, and notifications keep running. `0.1.17` keeps everything running.
- Client requires `herdr-keepd` running locally (installed automatically by `scripts/install.py`); any remote `herdr-core` host that should sync projects/threads/diffs/PRs also needs `herdr-keepd` (`--daemon-only`). If a remote lacks it, the banner and **Settings → Machines** report `"keepd not installed"` with a one-click install prompt copy button.
- `scripts/install.py` validates cached `layouts/.state/keep.json` and recreates it if corrupted or duplicated (or when `--reset-layout-state` is passed).

## Done when

1. `herdr-app check` passes cleanly across all 24 `keep-*` mods.
2. `herdr-keepd status --json` prints `"running": true` with `"schema_range": {"min": 3, "max": 3}`.
3. Switching layout with `herdr-app do layout.switch --name keep` (or `Ctrl+Shift+L` → `keep`) renders sidebar, header, and terminal panes without errors; `Ctrl+Shift+L` returns cleanly to any prior layout.
4. Any connected remote hosts appear in **Settings → Machines** with `connected` status (or `keepd not installed` if `--daemon-only` has not been run on that remote yet).
