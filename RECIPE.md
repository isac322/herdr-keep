# herdr-keep

A multi-machine agent workspace layout and dark/light theme pair for Herdr (`0.1.17+`), backed by `herdr-keepd`, a Rust SQLite WAL sidecar daemon and SSH hub that persists projects and threads, monitors git/PR status, idles/unloads settled sessions, and aggregates 1 local host plus any number of remote `herdr-core` machines over one schema-versioned connection (`KeepClient`, TCP NDJSON with WebSocket fallback).

---

## Agent Installation Instructions

Read this section completely before touching any files in `~/.config/herdr-app`.

> **CRITICAL — Do NOT raw-copy `mods/keep-*/` folders manually.**
> Inside this repository, each `mods/keep-*/` folder contains `main.ts`, plus `link.ts` for a terminal link handler (`keep-files`), (built to JS in `dist/` via `bun run build`, or prebuilt in release tarballs). Shared modules (`src/keep_core.ts`, `src/keep_ui_sdk.ts`, `src/keep_ui.ts`, `src/keep_file_stage.ts`, `src/keep_client.ts`, `src/keep_schema_version.ts`, `src/keep_session_semantics.ts`, `src/keep_i18n.ts`, `src/keep_folder_browser.ts`, `src/keep_links.ts`, `src/keep_types.ts`), `mod.json` manifests, and icons live outside `mods/` and are assembled atomically by `scripts/install.py`. Dev/QA builds also support an opt-in UI bridge (`src/keep_ui_bridge.ts` via `install.py --qa-bridge` + `herdr-keepd --ui-bridge` / `HERDR_KEEP_UI_BRIDGE=1`), which is excluded from release builds and tarballs.

### 1. Security & Disclosure (Tell the User First per `AGENTS.md`)

Before installing, inform the user that `herdr-keep`:
- **Downloads a prebuilt binary from GitHub Releases** (`https://github.com/isac322/herdr-keep/releases`), verifying it against `SHA256SUMS.txt` and `herdr-keepd version --json` (falls back to local `cargo build --release` if Rust is installed, or POSIX shell hook script `bin/herdr-hook-json.sh`).
- **Runs a local sidecar daemon (`herdr-keepd`)** listening on `127.0.0.1:<port>` (loopback TCP NDJSON and WebSocket fallback `ws://127.0.0.1:<port>/ws`, protected by a per-boot 256-bit hex token in `0600` `~/.local/state/herdr-keepd/<session>/ws.json`) and `~/.local/state/herdr-keepd/<session>/daemon.sock` (or `\\.\pipe\herdr-keepd-...` on Windows).
- **Connects over SSH to registered Herdr remotes**: for every reachable machine in `hc machine ls`, local `herdr-keepd` spawns `ssh -T -o BatchMode=yes <target> ... herdr-keepd connect` (or the machine's `via` command) to sync remote state simultaneously alongside local workspaces.
- **Executes external tools & installs session hooks**: runs `hc`, `git`, and `gh` (worktrees, diffs, open PR status); writes `~/.config/herdr-app/agent-hooks/claude-plugin`, updates `programs.json` for `claude`/`antigravity`/`codex`/`omp`/`omo` and `~/.gemini/config/hooks.json` (only if that file already exists).
- **Tracks the pull requests each thread pushes, without touching your git or shell config**: `herdr-keepd` watches each repository's remote-tracking reflogs (`.git/logs/refs/remotes/`). Git writes an `update by push` entry there when you push to a named remote whose fetch refspec maps the branch to a tracking ref and reflogs are on (`core.logAllRefUpdates`, the default in non-bare repositories); a push to a bare URL leaves no trace and is not tracked. The push goes to the tab whose terminal ran `git push` / `gh pr create` at that moment, else the tab working in the worktree whose `HEAD` is the pushed commit, else the one busy tab in that repository; anything ambiguous is credited to nobody. Claude Code, Codex and omp started from Herdr or by Keep also get a `pre-push` hook through their own environment (`GIT_CONFIG_*`, git 2.54+, file `~/.config/herdr-app/git/herdr-keep.gitconfig`; Claude through its `SessionStart` hook, Codex through `-c shell_environment_policy.set`, which replaces any `GIT_CONFIG_*` already in Codex's shell, omp through `-e ~/.config/herdr-app/git/herdr-keep-omp.ts`, an extension loaded for that run only), which names the exact terminal even for a worktree no tab is in. Git runs that hook before the push, also for `--dry-run` or a push the remote rejects, so the reflog entry has to confirm it; without one, only a pull request containing the pushed commit is tracked. A branch can have several tracked pull requests (a new one after a merge, one per base branch). A merged or closed pull request, or one from a fork, is tracked only when it contains a commit the thread pushed; an open one also when it appeared after a confirmed push. When every tracked PR is merged or closed and no pushed commit is still waiting for its PR (the wait ends two hours after the last push), the daemon looks all its branches up once more, so a PR opened moments ago still counts, and the idle thread settles once. If GitHub cannot be read then, the thread stays open and the lookup is retried every five minutes, also for a repository that was deleted or that your `gh` account cannot access; the inactivity settle still applies. Resuming it afterwards keeps it open, unless a closed PR is reopened and then merged or closed again, or the thread pushes new work or opens another PR that finishes. A PR opened later from the same branch without a new push is still picked up for two hours after the last one was merged, and after that while the branch is checked out in one of your threads, or if a PR of it was closed unmerged; the lookup before a settle covers every branch, however old. It shows on a thread that has already settled but does not move it back. The sidebar row, header and details panel show these PRs (open ones first, then pushes still waiting for a PR, then finished ones); a thread its PRs settled shows which ones did it. A PR on the checked-out branch that the thread did not push shows dimmed and never settles it. A push from outside Herdr into a worktree a tab is working in counts as that tab's push. `scripts/install.py --git-hooks off` removes the hook file, the Codex override and the omp extension. An omp you start by typing `omp` in a shell does not load the extension and is tracked by reflog only. Upgrading removes an `include.path` line v0.1.15 added to your global git config (or tells you to remove it when that config is a symlink).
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

*(Linux prebuilt `herdr-keepd` binaries ship as both `-gnu` archives (`herdr-keepd-linux-{x86_64,aarch64}-gnu.tar.gz`) and statically linked `musl` archives (`herdr-keepd-linux-{x86_64,aarch64}.tar.gz`) for `glibc` and `musl` distributions.)*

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

A full-window workspace laid out left-to-right into a collapsible sidebar and a main work column, styled in high-contrast dark (`keep`, `#08090b` canvas, `#0e1016` chrome, `#2563eb` accent, `#3b82f6` focus ring) and crisp light (`keep-light`, `#ffffff` canvas, `#f2f4f8` chrome, `#1d4ed8` accent):

- **Left `sidebar`** (`312px` default, `min: 220`, `max: 480`, `chrome` background):
  - Top **`side-head`** (`46px`, draggable titlebar region with macOS traffic light offset `[12, 17]`): sidebar collapse toggle plus previous/next thread controls and quick-filter actions.
  - Body **`threads-list`** (`keep-sidebar`): live search input, collapsible status shelves (**Working**, **Snoozed**, **Settled**, active/unread threads grouped by project across local + connected remote hosts with colored monograms or project favicons), and footer badges for **Pull requests**, **Machines** (highlights attention dot on offline/login/schema/not-installed issues), **Archived threads**, and **Keybinds**.
- **Right `work` column** (`surface` background):
  - Top **`header`** (`46px`, `keep-header`): active thread title, project/machine/branch pills, pin/settle/snooze controls, reattach shortcut when detached, unified panel toggle (`hdr-panel-toggle`), and overflow actions (`hdr-more`).
  - Alert **`banner`** (`40px`, `keep-banner`, hidden unless triggered): shows `daemon.offline`, schema mismatch (`server_too_old` / `client_too_old`), remote `herdr-keepd` `not_installed` alerts (with **Refresh** and **Machines** buttons). Snoozed, settled and woke notices for the active thread show in the status bar (`keep-statusbar`).
  - Main **`work-body`** split row (`padding: 0`, `gap: 0`):
    - **`work-content`** stack (`active: "work-stage"`): switches between **`work-stage`** (holding **`work-stage-row`** with **`terminal-col`** [`sub-tabs` `34px` `keep-subtabs` for child agents with inline branch/cross-project context, hover `↗` detach, stop, `+N` overflow, and `terminal.show` switching, above `active-tab` hosting terminal panes with `gap: 4`, `radius: 0`, `focus` border `1px` `accent`, hover `keep-pane` header `34px`, or **`keep-dormant`** placeholder when an idle/settled thread's PTY was unloaded cleanly] beside collapsible **`file-stage`** `min: 240`, plus collapsible **`file-stage-bottom`** `min: 180`, both hosting **`keep-file-viewer`**) and **`project-home`** (**`keep-project-home`**, vertical-centered thread launcher + multi-machine project view).
    - Collapsible right **`panel`** (`436px` default, `min: 200`, `max: 840`, hidden by default): **`panel-head`** (`42px`) switching a stack between **`keep-diff`** (Changes), **`keep-files`**, and **`keep-details`**.

## How it behaves

- **Agent status colors**: `working` (`#38bdf8` dark / `#0369a1` light), `blocked` (`#f59e0b` dark / `#92400e` light), `done` (`#34d399` dark / `#065f46` light), `idle` (`#9aa3b2` dark / `#525965` light), plus `unread` indicator when `lastTurn > seenTurn`.
- **Thread lifecycle**: Supports pinning, snoozing (with presets and automatic wake-up), settling (`workingHysteresisMs`; by itself after 7 days without agent activity, for a thread with a shell pane also without having it in front of an active window), automatic unloading of idle settled/snoozed threads into `keep-dormant` resume cards (a pane that works or waits for an approval, an answer or a plan review keeps its terminal; so does a tab with a running command, and for an hour after a command of 5 seconds or more ended), archiving, and worktree/storage cleanup policies.
- **Multi-machine sync & forwarding**: Every connected remote machine and the local machine appear together in the sidebar and project/thread selectors. UI RPCs route transparently to the owning daemon over SSH `herdr-keepd connect`, and all hosts stream live `state.patch` updates plus `sync.since` delta catch-up.
- **Terminal file links**: Ctrl/Cmd-clicking a file path in a terminal (`src/main.rs:12:5`, `./src/`, or `./lib.ts#L40` on `0.1.18+`) opens it in the **`keep-files`** panel, showing the panel if needed. A `:line` suffix scrolls the preview to that line and selects it (Herdr `0.1.18+` sends the line; `0.1.17` opens the file at the top). Links in remote terminals resolve against that terminal's cwd and read through the remote `herdr-keepd`. Unlined local links matching the curated non-text extension list (images, PDFs, archives, media, binaries) pass to the system opener; unlisted binary formats can show a preview error, and unsuffixed directories with a matching extension pass as well, while unlisted directories fall back to opening the folder in Files. Everything also passes when **Settings → Open terminal file links in the Files panel** is off. `keep-files/link.js` handles the clicks, and `layouts/keep.json` lists it under root `link_handlers`.
- **Shortcuts (`layout:keep` section in `keys.json`)**:
  - **macOS**: `cmd-]` / `cmd-[` next / previous thread in sidebar order (collapsed groups and shelves included), `cmd-1`…`cmd-9` nth thread on screen, `cmd-shift-u` next thread that needs attention, `cmd-p` search threads, `cmd-shift-]` / `cmd-shift-[` next / previous top tab, `ctrl-1`…`ctrl-9` nth top tab, `cmd-b` toggle sidebar, `cmd-n` / `cmd-shift-n` new thread, `cmd-shift-o` new project, `cmd-shift-,` settings, `f2` / `cmd-shift-r` rename thread, `cmd-shift-b` toggle panel, `cmd-shift-h` project home, `cmd-shift-s` toggle settle, `cmd-alt-z` open snooze, `cmd-shift-m` open handoff, `cmd-alt-p` toggle pin. `cmd-shift-l` (Herdr's layout switch) goes to the terminal.
  - **Linux**: `ctrl-tab` / `ctrl-shift-tab` next / previous thread in sidebar order (collapsed groups and shelves included), `ctrl-1`…`ctrl-9` nth thread on screen, `alt-shift-u` next thread that needs attention, `ctrl-shift-k` search threads, `alt-]` / `alt-[` next / previous top tab, `alt-1`…`alt-9` nth top tab, `alt-shift-b` toggle sidebar, `ctrl-shift-n` / `alt-shift-n` new thread, `alt-shift-o` new project, `alt-,` / `alt-shift-,` settings, `f2` / `alt-shift-r` rename thread, `alt-shift-i` toggle panel, `alt-shift-h` project home, `alt-shift-s` toggle settle, `alt-shift-z` open snooze, `alt-shift-m` open handoff, `alt-shift-p` toggle pin. `alt-l`, `alt-up`, `alt-down` and `ctrl-shift-l` go to the terminal, so agents receive them.
  - **Windows**: `ctrl-tab` / `ctrl-shift-tab` next / previous thread in sidebar order (collapsed groups and shelves included), `ctrl-1`…`ctrl-9` nth thread on screen, `alt-shift-u` next thread that needs attention, `ctrl-shift-k` search threads, `alt-]` / `alt-[` next / previous top tab, `alt-1`…`alt-9` nth top tab, `alt-shift-b` toggle sidebar, `ctrl-shift-n` / `alt-shift-n` new thread, `alt-shift-o` new project, `alt-,` / `alt-shift-,` settings, `f2` / `alt-shift-r` rename thread, `alt-shift-i` toggle panel, `alt-shift-h` project home, `alt-shift-s` toggle settle, `alt-shift-z` open snooze, `alt-shift-m` open handoff, `alt-shift-p` toggle pin. `alt-l`, `alt-up`, `alt-down` and `ctrl-shift-l` go to the terminal, so agents receive them.
- **Command palette (herdr-app 0.1.18+)**: `keep-header`'s `mod.json` adds a **Keep** group to the herdr command palette (`Keep: New thread`, `Keep: New project`, `Keep: Settings`, `Keep: Pull requests`, `Keep: Switch session to another machine`). Titles are English like the rest of the palette; Korean labels from `src/keep_i18n.ts` are search words, so typing `새 스레드` also finds them. herdr-app 0.1.17 ignores the field. These dialogs require an active, visible `keep-header` (including custom layouts with a running, shown Keep header); when opened without one, they issue zero daemon RPCs and prompt to recover in place (**Show Keep header** for a manually hidden header or inactive stack, **Open Settings → Look** when a `keep` layout option hides the header, or **Switch to Keep layout** from other layouts). Layout-scoped commands (`toggle_sidebar`, `toggle_panel`, thread actions) remain on `layout:keep` shortcuts until herdr supports scoping mod palette rows by layout.

## Built from

- **Layout & Themes**: `layouts/keep.json`, `themes/keep.json`, `themes/keep-light.json`, `manifest.json`.
- **Mods (26 total)**:
  - Embedded layout blocks: `keep-side-head`, `keep-sidebar`, `keep-header`, `keep-subtabs`, `keep-banner`, `keep-statusbar`, `keep-toast`, `keep-project-home` (`focusable: true`), `keep-dormant` (`focusable: true`), `keep-pane`, `keep-file-viewer` (`focusable: true`), `keep-panel-head`, `keep-diff`, `keep-files`, `keep-details`.
  - Popups/dialogs: `keep-snooze`, `keep-handoff`, `keep-project-filter`, `keep-context-menu`, `keep-file-picker`, `keep-new-thread`, `keep-new-project`, `keep-settings`, `keep-prs`, `keep-archive`, `keep-confirm`.
- **Shared TypeScript SDK & Localization**: `src/keep_client.ts` (`KeepClient` loopback TCP NDJSON client with WebSocket fallback, strict Frame-1 `hello`/`welcome` schema negotiation pinned to `CLIENT_SCHEMA_VERSION = 3`), `src/keep_schema_version.ts`, `src/keep_session_semantics.ts`, `src/keep_ui_sdk.ts`, `src/keep_ui.ts`, `src/keep_file_stage.ts`, `src/keep_links.ts`, `src/keep_core.ts`, `src/keep_i18n.ts` (EN/KO), `src/keep_folder_browser.ts`, `src/keep_types.ts`, `src/icons/` (plus QA-only `src/keep_ui_bridge.ts` excluded from release tarballs).
- **Sidecar Daemon & Hooks**: `server/` (`herdr-keepd` Rust binary, SQLite WAL `state.db`, `git_pr`/`pending_prs`/`auto_fetch`/`git_cmd`/`fs_api`/`reconciler`/`scheduler`/`sessions`/`handoff` workers, `hub.rs` SSH peer manager), `agent-hooks/claude-plugin/`, `config/programs.keep.json`, `config/keys.{macos,linux,windows}.json`, `bin/herdr-hook-json.sh`.

## Watch out

- Never copy `mods/keep-*` without building via `bun run build` and running `scripts/install.py`. Every mod folder receives `mod.json` and one self-contained, minified `main.js` with the shared modules it uses built in; `keep-sidebar` also receives `icons/`, and mods with `"linkHandler": true` in `manifest.json` (`keep-files`) also receive `link.js`. To read a minified stack trace, use the source maps in `dist/bundle-maps` (or `herdr-keep-client-maps.tar.gz` from the matching release).
- Requires **Herdr `0.1.17+`** (`Settings → Look` layout options `pane_gaps`, `pane_header`, `inactive_pane_dim`, and `terminal_padding` apply on **Herdr App `0.1.19+`**; on `0.1.17`–`0.1.18`, the layout loads normally and ignores `options`).
- On **Herdr `0.1.18+`**, while the window is hidden (`window().visible === false`), the sidebar's working-time tick and the Diff/Files folder-watch reloads pause and resume when the window shows; the daemon WebSocket, outbox, and notifications keep running. `0.1.17` keeps everything running.
- Client requires `herdr-keepd` running locally (installed automatically by `scripts/install.py`); any remote `herdr-core` host that should sync projects/threads/diffs/PRs also needs `herdr-keepd` (`--daemon-only`). If a remote lacks it, the banner and **Settings → Machines** report it (`Not installed`) with a one-click install prompt copy button.
- `scripts/install.py` validates cached `layouts/.state/keep.json` and recreates it if corrupted or duplicated (or when `--reset-layout-state` is passed).

## Done when

1. `herdr-app check` passes cleanly across all 26 `keep-*` mods.
2. `herdr-keepd status --json` prints `"running": true` with `"schema_range": {"min": 3, "max": 3}`.
3. Switching layout with `herdr-app do layout.switch --name keep` (or `Ctrl+Shift+L` → `keep`) renders sidebar, header, and terminal panes without errors; `Ctrl+Shift+L` returns cleanly to any prior layout.
4. Any connected remote hosts appear in **Settings → Machines** with `Online` status (or `Not installed` if `--daemon-only` has not been run on that remote yet).
