# Keep for Android

A native Android client for herdr-keep. It shows your Keep threads from every machine, attaches to their live terminals, and alerts you when an agent needs you. The phone talks to your machines over SSH. Nothing runs between them, and nothing new is installed on the machines.

Requirements on each machine: `sshd`, herdr-core (`hc`), and herdr-keepd running. Without keepd, the machine still connects, but Keep features (threads, pin, snooze, new thread) are off.

## Architecture

```mermaid
flowchart LR
  subgraph Phone
    UI[Compose UI<br/>Inbox · Session · Machines]
    VM[Hub / MachineConn<br/>Kotlin StateFlow]
    TV[TerminalCanvasView<br/>IME · gestures · draw]
    Core[Rust core .so<br/>UniFFI]
    UI --> VM
    UI --> TV
    VM --> Core
    TV --> Core
  end
  subgraph Machine
    SSHD[sshd]
    HC[hc connect<br/>herdr-core]
    KD[herdr-keepd<br/>daemon.sock]
  end
  Core -- "one SSH connection" --> SSHD
  SSHD -- "exec channel: framed JSON-RPC" --> HC
  SSHD -- "direct-streamlocal: NDJSON v3" --> KD
```

One SSH connection per machine carries two channels:

| Channel | Protocol | Used for |
|---|---|---|
| `hc connect` (exec) | herdr-core JSON-RPC, framed mode | terminal list and events, `terminal.attach` streams, `terminal.run`, `terminal.put`, the `herdr-app` document |
| keepd `daemon.sock` (direct-streamlocal, `nc -U` fallback) | herdr-keepd schema v3 NDJSON | `state.snapshot`, `session.*` actions, `workspace.prepare_thread`, push events |

The phone connects as a keepd client of kind `mobile`, so keepd's local-UID trust applies over SSH just as it does for local CLI tools. Remote peers that a hub machine already reaches with `herdr-keepd connect` appear through `state.snapshot {"machine":"all"}`. Their terminals are attached through the hub's `hc` as `alias/t7`.

### Layers

| Layer | Path | Language | Owns |
|---|---|---|---|
| Core | `core/` | Rust (edition 2024) | SSH (`russh`, external ECDSA P-256 signer backed by Android Keystore, pinned host key), herdr-core framed client with flow-control credit, keepd client, terminal engine (`alacritty_terminal`), key and paste encoding, UniFFI surface |
| Data | `app/src/main/kotlin/.../data` | Kotlin | Machine connections, reconnect with backoff, session model from keepd snapshots and events, actions, new-thread flow |
| Terminal | `.../term` | Kotlin | Canvas renderer (cell grid, box drawing, wide glyphs, symbol fallback fonts), IME composition, gestures, vsync-batched frames |
| UI | `.../ui` | Kotlin, Jetpack Compose | Inbox, session, machines, settings, sheets; Keep desktop tokens (0px corners, dark palette) |
| Alerts | `.../notify` | Kotlin | Foreground service that keeps connections open and posts "needs you" and "turn finished" notifications |

The core holds everything that is protocol- or terminal-shaped. An iOS client can reuse it unchanged through UniFFI's Swift bindings; only the UI and platform glue (Keychain, background modes, APNs) would be new.

### Terminal input and display

- Text from the keyboard is composed in place: Hangul and other IME compositions draw underlined at the cursor and reach the program only when the keyboard commits them.
- Keys follow the program's modes (application cursor, kitty keyboard disambiguation, bracketed paste). Ctrl and Alt on the key bar latch for the next key.
- The input field sends edits as you type, so interactive menus can open before you press Enter. Images go to the agent's machine with `terminal.put`, and the path is inserted into the message.
- **Terminal size** (Settings): *Fit to phone* resizes the program to the phone's grid. *Keep desktop size* never resizes and scales text so the desktop width fits.
- Scrolling moves through local history on the main screen. In full-screen programs, it sends wheel events (mouse mode) or arrow keys (alternate scroll), as a desktop terminal does.

### New thread

keepd has no single "create session" RPC. herdr-app normally creates the tab. The phone follows the same steps:

1. `workspace.prepare_thread` prepares the worktree, scratch folder, or repo, and returns the folder and launch argv.
2. `terminal.run` starts the agent with `keep: true`.
3. A compare-and-swap `doc.set` adds the space and tab to the `herdr-app` document.
4. `terminal.label` sets `herdr.space` and `herdr.tab`; keepd's reconciler picks the tab up as a session.

## MVP scope

| Area | In this build |
|---|---|
| Machines | Add by host, port, and user; host key pinned on first use; changed-key warning |
| SSH key | One ECDSA P-256 key in Android Keystore (StrongBox first, then the secure chip), used for every machine. The private key never leaves Keystore. Signing needs a fingerprint or the screen lock, and one unlock lasts 5 minutes, so connecting several machines in a row asks once. In the background Keep never prompts; it keeps live sessions and posts "Unlock Keep to reconnect". Installs with the older Ed25519 key keep working and can switch each machine (or all) to the new key, which updates `authorized_keys` over SSH. If the screen lock is removed, Android destroys the key; Keep makes a new one and asks you to add it again. |
| Layout | Wide screens (600 dp and up) show a 56 dp sidebar beside the terminal. It shows pinned and other unsettled threads with project, agent and status marks. Working threads sit at the bottom. The terminal header shows the title, status, helper tabs, pin, snooze and ⋯. Narrow screens show a compact bar with the title, ⋯ and thread count. When you have multiple machines, each has a colored label above the terminal and in the sidebar, plus a dot on the collapsed rail. Change the colors in Settings → Machines. |
| Sidebar | The same sidebar widens under your finger: swipe right on the sidebar or anywhere beside it (terminal or the empty "Pick a thread" pane) to expand it, left to collapse it (back also collapses). Expanded, it looks like the desktop Keep sidebar: pinned and unsettled threads at the top, then Working, Snoozed, and Settled shelves at the bottom (each collapsed until you open it, and remembered). Only a clearly horizontal swipe counts (at least √3 times its vertical travel); a fast flick or crossing halfway decides. Expanded, the sidebar always covers the terminal, so the terminal never resizes. Hold the expanded sidebar's right edge to resize it (240–360 dp). The sidebar's state, width, and shelves are remembered. On narrow screens the count button or a right swipe opens the same sidebar over the terminal. |
| Settings | Desktop client settings: thread list organization, helper tabs, appearance (system, dark, light) and language (system, English, Korean), and safety prompts. Phone settings: terminal size, font size, key bar. Daemon policies keep coming from keepd: snooze presets and auto-resume. Settings opens from the gear at the bottom of the expanded sidebar; Machines is inside Settings |
| Key bar | In Settings → Key bar, choose a layout to preview and apply it. Customize Current to set key order, sizes and rows. A: swipe up for the second key or left for text input. B: tap the handle for a centered ring, hold and drag it for arrow keys, or double-tap and hold the terminal to slide to a key. C: use the keyboard button to type, or move the directional pad by its grip. D: use the right rail when unfolded or the floating joystick when folded. |
| Session | Live terminal; tabs for each pane and helper agent; key bar while typing; compose bar with image attach; Dormant preview and Resume. When a machine cannot connect, a line names the reason and its fix (Unlock, Reconnect, or review the host key) |
| Terminal | Opening the keyboard does not resize the program: the grid keeps its rows and the cursor row stays in view. Only width, font, or fit changes resize it, once, after the change settles. `http`/`https` URLs and OSC 8 links are underlined and open on tap. Long-press selects a word in place; drag to extend, move the handles, and copy from the floating toolbar. Copy screen text copies what is on screen |
| Actions | Pin, snooze presets, wake, settle (keep or end helpers), unsettle, rename, unload, archive, end a helper, mark seen on open |
| New thread | Project, worktree, repo, or scratch; agent picked from what keepd finds on the machine |
| Alerts | Ongoing connection notification; "needs you" and "turn finished" alerts that open the thread; no alert for the thread on screen |
| Connection | Reconnect with backoff; on a network change or return to the foreground, every connection must answer a ping within 4s or is redialed at once (about 3s back to a live terminal); a banner shows while reconnecting, and an unsent message stays in the compose bar |
| Foldables | Two panes from 700dp wide (inbox and session side by side); one pane on the cover screen; folding keeps the open thread |

Not in this build: diff, files, and PR panels; handoff between machines; settings sync; push notifications without a resident connection; iOS.

## Build

Toolchain: JDK 21, Android SDK 37.2 with NDK 30, Rust with the `aarch64-linux-android` target, and `cargo-ndk`.

```sh
cd android
./gradlew :app:assembleRelease      # runs scripts/build-core.sh first
```

`scripts/build-core.sh` builds `libkeep_mobile_core.so` and generates the Kotlin bindings into `app/src/generated/kotlin`. Both outputs are gitignored. Release signing reads `keystore.properties` (`storeFile`, `storePassword`, `keyAlias`, `keyPassword`); without it, release builds use the debug key. Keep the release key: Android installs an update only when it is signed with the same key.

Install on a phone: copy the APK over, open it, and allow installs from that app. Then add `~/.ssh/authorized_keys` on each machine with the key shown on the Machines screen.

## Tests

| Suite | Command | Covers |
|---|---|---|
| Core unit | `cargo test --manifest-path core/Cargo.toml` | frame layout, RPC errors, key, paste, and Hangul encoding, wide-glyph runs, history text, key generation |
| Core end-to-end | `KEEP_SMOKE_HOST=… KEEP_SMOKE_PORT=… KEEP_SMOKE_KEY=… cargo run --example smoke` | real SSH, host-key pinning, hc and keepd handshakes, run, attach, Korean echo, kill |
| App unit | `./gradlew :app:testDebugUnitTest` | sidebar buckets and stable order, swipe axis lock and settle (velocity and halfway), label reveal, sidebar width bounds, duplicate resize suppression, live input diffing, key bar layout and config validation, time format, snooze presets |
| Instrumented | `./gradlew :app:connectedDebugAndroidTest` | IME composition, backspace during composition, Enter paths, latched Ctrl |

Manual QA ran on a Pixel 10 Pro Fold emulator (Android 17) against an isolated stack on the build machine: `sshd` on 127.0.0.1:2222 with its own host key and authorized_keys, plus `HC_SESSION=keepqa` for both herdr-core and herdr-keepd, so the real sessions stay untouched. The emulator reaches it at `10.0.2.2:2222`.

## Android 17 note

On Android 17, open **Settings → Machines** and allow *Nearby devices* to reach private addresses on Wi-Fi. VPN and mobile data connections are exempt. On Android 13 or later, allow notifications under **Settings → Alerts** to receive background updates.
