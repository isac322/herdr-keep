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
- Messages typed in the compose bar go in as one bracketed paste, then Enter. Images go to the agent's machine with `terminal.put`, and the path is inserted into the message.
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
| Sidebar | Same order and rows as the desktop `keep-sidebar`: headerless Pinned and Active, then Working, Snoozed, and Settled (10 rows, more on demand); optional Needs attention group; By Project mode with repository grouping; search with projects and results; project filter; add project; archived threads; header with toggle, previous, and next thread |
| Sidebar gestures | On the unfolded screen, swipe the terminal (or the thread list) left to hide the sidebar and right to show it; the sidebar follows your finger. On the cover screen, swiping the terminal right goes back to the list. Only a clearly horizontal swipe counts (at least √3 times its vertical travel), so scrolling, pinching, and the opposite direction stay with the terminal. Long-press the sidebar's right edge, then drag to resize live. The terminal keeps its size during any of these and is resized once when the motion ends. |
| Settings | Desktop client settings in the desktop order: sidebar presets, organization, emphasis and density, appearance (system, dark, light) and language (system, English, Korean), and safety prompts. Phone settings: terminal size, font size, sidebar width, key bar. Daemon policies keep coming from keepd: snooze presets and auto-resume |
| Key bar | Keys, order, and per-key size (XS 36, S 44, M 52, L 64 dp) are editable, in one or two rows. The bar shows the longest prefix of your order that fits; the rest open from ⋯. Ctrl and Alt latch for the next key from the bar or the keyboard |
| Session | Live terminal; tabs for each pane and helper agent; key bar; compose bar with image attach; copy screen text; Dormant preview and Resume |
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
| App unit | `./gradlew :app:testDebugUnitTest` | sidebar order and grouping against desktop rules, terminal and sidebar swipe classification and settle, live input diffing, resize bounds and detents, key bar layout and config validation, time format, snooze presets |
| Instrumented | `./gradlew :app:connectedDebugAndroidTest` | IME composition, backspace during composition, Enter paths, latched Ctrl |

Manual QA ran on a Pixel 10 Pro Fold emulator (Android 17) against an isolated stack on the build machine: `sshd` on 127.0.0.1:2222 with its own host key and authorized_keys, plus `HC_SESSION=keepqa` for both herdr-core and herdr-keepd, so the real sessions stay untouched. The emulator reaches it at `10.0.2.2:2222`.

## Android 17 note

Apps that target Android 17 need the *Nearby devices* (local network) permission to reach private addresses on Wi-Fi. The app asks for it at start. Addresses reached through a VPN (WireGuard, Tailscale) or mobile data do not need it.
