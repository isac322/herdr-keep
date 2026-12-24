# Herdr Keep for Android

A native Android client for herdr-keep. It lists your Keep threads from every machine, opens their live terminals, and alerts you when an agent needs an answer or finishes a turn. The phone connects to your machines directly over SSH, with no relay service in between.

The app has its own version and releases, separate from desktop herdr-keep.

## Requirements

- **Phone:** Android 10 or later, 64-bit ARM, with a screen lock.
- **Each machine:** an SSH server you can reach from the phone (LAN, VPN or public address), [Herdr](https://herdr.dev)'s `hc`, and a running `herdr-keepd` that supports schema 3 (see [Install](../README.md#install-with-an-agent-recommended)). `herdr-keepd status --json` shows both its state and `schema_range`.

Without `herdr-keepd` a machine still connects, but its Keep features (threads, pin, snooze, new thread) are off. Machines that a connected machine already syncs with through `herdr-keepd` appear in the app too, so you may only need to add one.

## Install

1. Open [Releases](https://github.com/isac322/herdr-keep/releases) and pick the newest one named **Herdr Keep for Android** (tag `android-vX.Y.Z`). The release marked "Latest" is always the desktop one.
2. Download `keep-android-X.Y.Z.apk` and its `.sha256` file, and check them with `sha256sum -c keep-android-X.Y.Z.apk.sha256` (`shasum -a 256 -c` on macOS).
3. Open the APK on the phone and allow installs from that app.

To update, install a newer APK over the old one. Android accepts it only if it is signed with the same key. Uninstalling the app deletes its SSH key and settings.

## Connect a machine

1. On first launch the app asks you to set up a machine. Later, use **Settings → Machines**.
2. Tap **Copy install command** and run the command on the machine, as the user the phone will log in as. It adds the phone's public key to `~/.ssh/authorized_keys`. **Show public key** lets you copy or share the key itself.
3. Enter the host, user and port, then tap **Connect machine**.
4. The app shows the machine's host key fingerprint. Compare it with the output of this command on the machine, then tap **Trust and connect**:

   ```sh
   ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
   ```

The app asks for your fingerprint or screen lock when the key is locked. An unlock lasts 5 minutes, and unlocking the phone counts too, so this prompt can come before the host key check, after it, or not at all.

On Android 17 or later, allow **Nearby devices** to reach machines on your Wi-Fi. VPN and mobile data connections do not need it. On Android 13 or later, allow notifications to get alerts.

## Security model

- **The SSH key stays in Android Keystore.** It is an ECDSA P-256 key that cannot be exported. The app uses StrongBox when the phone has it, then other secure hardware, and the Machines screen says where the key is stored.
- **Signing needs you.** A fingerprint or the screen lock unlocks the key for 5 minutes. In the background the app never prompts: open connections stay open, and if a reconnect needs the key you get an "Unlock Herdr Keep to reconnect" notification.
- **Host keys are confirmed, not trusted silently.** The app does not log in to a new machine until you accept its fingerprint. If a pinned key changes, the app stops, shows the old and new fingerprints, and connects only if you accept the new one.
- **The key gives a full login.** Whoever can unlock the phone can run commands as that user on your machines. If you lose the phone, delete its `keep-android@…` line from `~/.ssh/authorized_keys` on each machine.
- **Removing the screen lock destroys the key.** The app then makes a new one, which you add to each machine again.
- **Data stays between the phone and your machines.** App data is excluded from Android backup.

## Use

- **Layout:** from 600 dp wide, such as an unfolded foldable, a 56 dp sidebar sits beside the terminal. Swipe right to widen it over the terminal and left to collapse it. Narrower screens show one pane with a title bar.
- **Terminal size:** *Fit to phone* resizes the program to the phone's grid. *Keep desktop size* never resizes it and scales the text instead. Opening the keyboard does not resize the program in either mode.
- **Input:** text goes to the program as you type, and IME compositions such as Hangul are sent when committed. Attach an image to upload it to the machine and insert its path.
- **Keys:** a row of terminal keys stays above the input field, with or without the keyboard. Tap Ctrl or Alt for the next key, and the row shows useful combinations; hold it to lock, tap to unlock. You can also hold it and press another key with a second finger.
- **Key pad:** the button left of the input field swaps the keyboard for numbers, arrows, Enter and Ctrl+C, enough to answer an agent without typing.
- **Key bar settings:** edit the keys, their order and sizes, or choose another layout, under **Settings → Key bar**.
- **Focus:** with no thread open, the app lists the threads that need you. Settling or snoozing the open thread moves on to the next one; **Undo** brings it back.
- **Alerts:** with **Stay connected in the background** on, a foreground service keeps the SSH connections open and shows an ongoing notification. There is no push server.

The app does not have the desktop's diff, file and pull request panels.

## How it works

```mermaid
flowchart LR
  subgraph Phone
    UI[Kotlin / Compose UI] --> Core[Rust core via UniFFI]
  end
  subgraph Machine
    SSHD[sshd] --> HC["hc connect<br/>herdr-core"]
    SSHD --> KD["herdr-keepd<br/>daemon.sock"]
  end
  Core -- one SSH connection --> SSHD
```

One SSH connection per machine carries two channels: `hc connect` for terminals, and the `herdr-keepd` socket (through `nc -U` if the server forbids socket forwarding) for threads, in [protocol](../docs/PROTOCOL.md) schema 3.

| Path | Contents |
|---|---|
| `core/` | Rust, everything another platform would share: SSH (`russh`), the herdr-core and herdr-keepd clients, terminal engine (`alacritty_terminal`), state of all machines, projects, thread list, titles, alerts, commands |
| `app/src/main/kotlin/…/data` | When and over which network to connect, saved settings, Keystore key |
| `…/term` | Canvas terminal renderer, IME, gestures |
| `…/ui`, `…/notify` | Screens, sidebar, key bar; foreground service and alerts |

New logic goes into `core/` unless it needs Android; [the rule](../.agents/rules/android-invariants.md#shared-core) lists what belongs where.

The agent catalog (`../protocol/agents.json`, compiled into the core) and icons (`../src/icons`, bundled as assets) are shared with the desktop mods.

## Build

You need a JDK 21, on macOS or x86-64 Linux. Everything else is installed at pinned versions by one script, into `~/.cache/keep-android`, shared by all your worktrees:

```sh
. "$(.agents/skills/herdr-keep-android-qa/scripts/setup.sh)"   # prints the environment file to source
cd android
./gradlew :app:assembleDebug
```

The versions are in [toolchain.env](toolchain.env), except the NDK's, which is `ndkVersion` in `app/build.gradle.kts`.

Gradle runs `scripts/build-core.sh` first, which builds the Rust library and generates its Kotlin bindings and license notices. The outputs are gitignored. Add `-Pkeep.skipCore` to reuse them when only Kotlin changed. Unit tests run the same core, built for your computer.

Release signing reads `android/keystore.properties` (gitignored: `storeFile`, `storePassword`, `keyAlias`, `keyPassword`) or the environment variables `KEEP_KEYSTORE_FILE`, `KEEP_KEYSTORE_PASSWORD`, `KEEP_KEY_ALIAS` and `KEEP_KEY_PASSWORD`; the environment wins. Without either, `:app:assembleRelease` writes an unsigned APK. An APK you sign yourself cannot update an installed official one.

## Test

```sh
.agents/skills/herdr-keep-android-qa/scripts/check.sh
```

This runs everything the Android CI job runs: Rust format, Clippy and tests, Kotlin unit tests, lint, and the release build. While you work, run one part from `android/`:

| Suite | Command |
|---|---|
| Rust core | `cargo test --manifest-path core/Cargo.toml --locked` |
| Kotlin unit tests | `./gradlew :app:testDebugUnitTest` |
| Core over real SSH | the smoke test in the QA skill |
| Instrumented (emulator) | `device.sh instrumented` in the QA skill |

To see the app without a device, run `.agents/skills/herdr-keep-android-qa/scripts/preview.sh`. It saves screenshots of the real UI over fake threads, and can tap, swipe and type first. It checks nothing by itself, and SSH, the daemon, notifications, the fingerprint and motion need the emulator. The QA skill compares the two.

Run the last two only against an emulator and an isolated machine. [The QA skill](../.agents/skills/herdr-keep-android-qa/SKILL.md) sets up both, separately for each worktree, and says which changes need them.

## Release

`versionName` and `versionCode` live only in `app/build.gradle.kts`. Pushing the tag `android-vX.Y.Z` builds, signs, verifies and publishes the APK. See [the release skill](../.agents/skills/herdr-keep-android-release/SKILL.md).

## License

[MIT](../LICENSE). Bundled fonts keep their own licenses, in `app/src/main/assets/licenses/`.
