---
name: herdr-keep-android-qa
description: >-
  See, drive and test Herdr Keep for Android (android/). preview.sh draws and operates the real UI in
  seconds without an emulator; the foldable emulator runs it against an isolated sshd, herdr-core and
  herdr-keepd. Covers which of the two a change needs, the limits of each, onboarding, fingerprint, resize
  counting, thread-switch timing, screenshots, traps, test tiers, and teardown. Use whenever you change or
  look at the Android UI, and before merging or releasing Android changes.
---

# Herdr Keep for Android QA

| Question | Answer |
|---|---|
| What does CI check? | "Lint, Test & Assemble (Android)" runs `scripts/check.sh`: Rust format, Clippy and tests, Kotlin unit and Robolectric tests (invariants I1 to I12, PRD decisions), Android lint, and the R8 release build. The Linux job runs `scripts/check_parity.py`, which checks that every guard in the PRD has its test. **No CI job uses a device.** |
| How do I see the app while I work? | `scripts/preview.sh`. Do not start an emulator for that; section 1 says what only an emulator can show. |
| What do I run before a pull request? | `scripts/check.sh`, and `python3 scripts/check_parity.py` from the repository root. For a one-time setup, run `scripts/setup.sh` first. |
| When do I need device QA? | When the table in section 1 says so. In short: anything a person sees or touches, except changes to wording or color values alone, and SSH, keys, and terminal size. |
| What goes in the pull request? | The PRD and invariant IDs the change touches (such as S5, T2, I5), and how each was checked. For UI: wide and cover screenshots. For device QA: the report in section 7. Name what you did not test. |

Read [docs/ANDROID_PRD.md](../../../docs/ANDROID_PRD.md) and [android-invariants.md](../../rules/android-invariants.md) before you change anything. A decision there changes only with the owner's approval.

**Several worktrees at once.** Every worktree can build, test and run QA at the same time without coordination:

- The toolchain is shared and read-only after setup. Build output stays in the worktree.
- Each QA run has its own `KEEP_QA_DIR`. It holds the SSH port, `hc` server, keepd, AVD, emulator port and adb server. The scripts read them from there, so never pass ports or serials yourself.
- Never use a run you did not create, and delete yours when you finish. An emulator takes about 5 GB of memory; if the machine is short, run `emulator.sh down` while you edit code.

Never test against your real sessions. The app can type into terminals, end threads and edit `~/.ssh/authorized_keys`. Use the emulator and the isolated stack below, not a personal phone or your own `sshd`.

For readability, layout and accessibility reviews, use [mobile-hci-audit](../mobile-hci-audit/SKILL.md) on top of this setup. Survey the screens with `preview.sh`; judge TalkBack, latency and motion on the emulator.

## 1. Pick the tool and the tier

### Preview or emulator

Start with `preview.sh`. Go to the emulator when the question is in its column, and to a real phone when the emulator cannot answer either.

| | `preview.sh` | Emulator (Tier 2) | Real phone |
|---|---|---|---|
| Runs | The real Kotlin UI and the core's rules on the JVM (Robolectric, Android 16) over a fake connection | The APK on Android 17, over real SSH to an isolated stack | The APK |
| Cost | About 10 seconds a run, no device | About 5 GB of memory, minutes to boot | Owner's hardware |
| Layout, themes, languages, font scale, both postures | Yes | Yes | Yes |
| Taps, long presses, swipes, typing, back, menus, sheets, settings | Yes | Yes | Yes |
| App UI does not resize the terminal | Yes, `resizes` in the `.txt` | Yes, with the resize counter | Yes |
| System bars, cutout, the keyboard itself | No: no bars, and only the space a keyboard takes | Yes | Yes |
| Result of a daemon action (pin, snooze, archive, new thread) | **No**, see below | Yes | Yes |
| Real agent output, scrollback, attach, reconnect | No | Yes | Yes |
| SSH, host keys, onboarding, state sync with a daemon | No, the connection is fake | Yes | Yes |
| Fingerprint, notifications, background, process death | No | Yes | Yes |
| Motion and speed | No, only settled frames | Partly: software rendering | Yes |
| R8 and the release APK | No | Yes | Yes |
| Samsung keyboard and Hangul composition, StrongBox | No | No | Yes |

Only the owner decides to test on a real phone. List what needs one as not tested.

A preview is not a check:

- **It asserts nothing.** It fails only when a step cannot run, so look at every image. When you fix a behavior, add a test to `AppInvariantTest` or `ProductDecisionTest`.
- **The fake daemon accepts everything.** The app shows "Pinned" or "Thread archived", but the row does not move. That is neither proof that the action works nor a bug.
- **The terminal is filler text** and never scrolls. The `.txt` lists what the terminal `received`; that proves what the UI sent, not that a program got it.
- **Report it as a preview.** Never call it device QA or a Tier 2 result.

### See and drive the app without a device

`preview.sh` performs each step as a touch, and saves a screenshot (`.png`) and the labels on the screen (`.txt`) after each one. Look at the images, change the code, and run it again.

```bash
q=.agents/skills/herdr-keep-android-qa/scripts
$q/setup.sh     # once per machine
$q/preview.sh   # the first screen: wide and cover, light and dark, English and Korean
$q/preview.sh --cover --dark --en 'swipe right' 'tap Explain the cache' 'type ls' 'tap @ss_thread_actions'
```

- The header of the script lists all options and steps. A failed step prints the labels that are on the screen.
- Every run starts from a fresh app and replays all steps. Each run also replaces the images of the last one in this worktree; copy them first for a before and after.
- To see another state, such as an empty list or another kind of thread, change the fake threads in `PreviewTest`.
- Only the front window takes steps: close a sheet or menu with `back` before you use what it covers.
- Text on the terminal canvas has no label; read it in the image. `@name` does not work for a string with a placeholder, such as `ss_terminal_address`.

### Tiers by change

| Change | Run | IDs |
|---|---|---|
| Docs, comments | nothing on a device | |
| `android/core` | Tier 1, plus the smoke test in section 3; Tier 2 if SSH, terminal or protocol behavior changed | I6, I11, C1 |
| Kotlin logic with unit tests | Tier 1 | |
| `protocol/agents.json`, `src/icons` | Tier 1, then look at the sidebar and the new-thread sheet in a preview and in Tier 2 | S8 |
| Only the wording of strings or color values | Tier 1 and a preview of every affected screen: wide and cover, light and dark, English and Korean, font scale 1.3. No emulator | L6, I10 |
| Other UI: layout, sizes, icons, components, gestures, motion | Tier 1 and a preview of every affected screen: wide and cover, light and dark, English and Korean, font scale 1.3. Then Tier 2 on the affected flows | S1 to S10, L1 to L7, I7 to I10 |
| Terminal size, keyboard, sidebar, key bar | Tier 2 with the resize counter | I4, I5, S5, T1, T2, T4 |
| Attach, reconnect, caching | Tier 2 with switch timing and the live-input check | I6, T6 |
| Alerts, background connection | Tier 2: the notification, lock screen and expired key flows in section 5 | C3 |
| Key, biometrics, host keys, permissions, manifest | Tier 2 from a clean install, plus the PIN-locked boot check | I11, I12, C2 |
| R8 rules, dependencies, AGP, release | All tiers on the signed release APK, installed over the previous release | C4, I12 |

The wording and color exception ends where the preview cannot show the result: notification text, system bar colors, permission and fingerprint prompts, and colors of real terminal output need Tier 2. So does a change that also touches anything else in this table.

- **Tier 1 (no device):** `check.sh`. It includes Robolectric tests of the whole app at both widths; [android-invariants.md](../../rules/android-invariants.md) lists what each one covers and what still needs a device.
- **Tier 2 (emulator):** sections 2 to 5, on the flows the change touches and their neighbors.
- **Tier 3 (instrumented):** `device.sh instrumented`, never Gradle directly. It refuses an emulator that has Herdr Keep installed, because Gradle uninstalls the app afterwards and that deletes its SSH key and settings. Use a second `KEEP_QA_DIR` with its own emulator. `DeviceKeyTest` needs a screen lock and must run more than 5 minutes after the last unlock.

## 2. Toolchain and emulator

The emulator needs an Apple silicon Mac: the APK contains only `arm64-v8a`, and Google publishes no arm64 emulator for other hosts. Tier 1 also runs on x86-64 Linux.

```bash
q=.agents/skills/herdr-keep-android-qa/scripts
$q/setup.sh --emulator                  # once per machine; quick when nothing is missing
export KEEP_QA_DIR=$($q/stack.sh new)   # unique for this run; export it in every shell
$q/emulator.sh up                       # creates this run's AVD, starts it, waits for boot
```

The emulator runs in the background until `emulator.sh down`. The wide display is 2076x2152 and the cover is 1080x2364.

`device.sh` drives this run's emulator. Send every other adb command through `device.sh adb`; plain `adb` talks to a different server and does not see this emulator.

```bash
$q/device.sh prepare      # once per AVD: sets PIN 1111 and enrolls a finger
$q/device.sh adb install -r <apk>
$q/device.sh launch
```

## 3. Isolated stack

```bash
$q/stack.sh up            # its own sshd, hc server and keepd; prints the port for the app
$q/stack.sh fingerprint   # what the app must show on first connection
$q/stack.sh run hc ls     # any hc or herdr-keepd command inside the stack
```

Each login and each `run` gets an empty environment with a private HOME under `$KEEP_QA_DIR`. `up` refuses a directory that `stack.sh new` did not create. Real agents have no credentials there, so use shells and fake agents. To test a `herdr-keepd` built from this branch, set `KEEP_QA_KEEPD=$PWD/server/target/debug/herdr-keepd` on `up`.

**Smoke test of the Rust core, without an emulator:**

```bash
key=$KEEP_QA_DIR/smoke_key
ssh-keygen -q -t ecdsa -b 256 -N '' -f "$key"
$q/stack.sh authorize "$(cat "$key.pub")"
port=$(sed -n 's/^Port //p' "$KEEP_QA_DIR/sshd_config")
. "$($q/setup.sh)"
KEEP_SMOKE_HOST=127.0.0.1 KEEP_SMOKE_PORT=$port KEEP_SMOKE_KEY=$key \
  cargo run --manifest-path android/core/Cargo.toml --example smoke
```

**Onboarding:** the emulator reaches the host's loopback at `10.0.2.2`.

1. Tap **Allow nearby devices** and allow it. Tap **Show public key**, find the `ecdsa-sha2-nistp256 …` line in `device.sh labels`, and pass it to `stack.sh authorize`.
2. Tap the host field by its placeholder (`device.sh tap '10.0.0.2 or mac.local'`) and type `10.0.2.2`. `KEYCODE_TAB` moves to the user name, then to the port: delete the `22` and type the port that `stack.sh up` printed. Close the keyboard, scroll down and tap **Connect machine**.
3. Tap **Review host key**, compare the fingerprint with `stack.sh fingerprint`, then tap **Trust and connect**.
4. Run `device.sh finger` whenever the unlock prompt opens. It opens only while the key is locked, so it can come before step 3, after it, or not at all. **Settings → Machines** then shows the machine online.
5. Tap **Allow notifications** on that page.
6. Create a thread: **New thread**, **No project**, **Shell**. `stack.sh run hc ls` shows its address, such as `t1`.

**Fake agent**, for the working, approval and done states. Save it as `$KEEP_QA_DIR/home/fake-agent.sh` and start it with `stack.sh run hc send t1 'sh ~/fake-agent.sh'`:

```sh
printf '\033]7501;state=working:app=claude\033\\'; sleep 15
printf '\033]7501;state=blocked:app=claude:kind=permission\033\\'
echo 'Allow edit to README.md? (y/n)'; read ans
printf '\033]7501;state=done:app=claude\033\\'; echo "got: $ans"; sleep 600
```

`hc send` refuses to type into a blocked terminal. Answer with `stack.sh run hc send --force t1 y`, and press `stack.sh run hc keys t1 ctrl+c` before you run the agent again.

For a helper tab, run `hc run --bg --name helper -- sleep 900` *inside* the thread's terminal, so that it gets a parent.

## 4. Drive and measure

Run one `device.sh` command at a time. Two at once fight over the screen, and `uiautomator` crashes.

**Tap by label, not by coordinate:** `device.sh labels`, `device.sh tap 'Settings'`. **Settings** is at the bottom of the expanded sidebar. Swipe with `device.sh adb shell input swipe x1 y1 x2 y2 300`; for a long press, use the same point twice and `1000`. For a drag after a long press, send `input motionevent DOWN`, `sleep 1`, `MOVE` and `UP` in a single `device.sh adb shell` call.

**Prove that input is live.** The app shows a cached frame while it attaches, so a screenshot does not prove a connection. Type a fresh value in the app, then read it on the host:

```bash
$q/device.sh tap 'Live input'    # focuses the input field and opens the keyboard
$q/device.sh adb shell input text 'echo%sQA-7f3a'   # %s is a space
$q/device.sh adb shell input keyevent KEYCODE_ENTER
$q/stack.sh run hc read t1 --lines 4
```

**Count resizes.** A remote resize makes a full-screen program redraw everything. Arm a counter in the thread's shell, do the action, then read it:

```bash
$q/stack.sh run hc send t1 'n=0; trap "n=\$((n+1))" WINCH; stty size'
# do the action several times in the app
$q/stack.sh run hc send t1 'echo resizes=$n; stty size'
$q/stack.sh run hc read t1 --lines 4
```

Expect 0 for opening and closing the keyboard and for expanding the sidebar, and one per settled fold, font or fit change. Use a plain shell: a program in the foreground delays the trap.

**Time thread switches.** Fill the top of two shell threads with a solid color each. For a cold first round, run `device.sh restart` and unlock the key. Then find the tap point of each thread in the collapsed sidebar (activity reorders it, so look right before the run) and run the timer:

```bash
$q/stack.sh run hc send t1 "clear; printf '\\033[48;2;10;220;20m%200s\\033[0m\\n' ''"
$q/stack.sh run hc send t2 "clear; printf '\\033[48;2;210;10;210m%200s\\033[0m\\n' ''"
$q/device.sh switch-timer --a 68,449 --b 68,588
```

Report the first round (cold) apart from the warm ones, and compare two builds only on the same emulator, posture and threads. The timer sees cached frames too, so also run the live-input check. For frame accuracy, use `device.sh adb shell screenrecord --display-id <id>` and count frames.

**Screenshots:** `device.sh shot out.png` captures the display that is on. A foldable has two displays. Plain `screencap` can pick the wrong one, and it prints a warning into the PNG data.

## 5. Flows that are easy to miss

- **Fold and unfold** with a thread open: `device.sh fold`, `device.sh unfold`. The thread stays open, and the PTY resizes once.
- **PIN-locked boot:** `device.sh adb reboot`, and do not unlock. The app must not run or crash before the first unlock. Then run `device.sh unlock` and `launch`, and check that it asks for the key once and reconnects.
- **Expired key:** wait 5 minutes, send the app to the background and restart the stack (`down`, `up`). Expect the "Unlock Herdr Keep to reconnect" notification and no prompt. Unlocking the device also unlocks the key.
- **Notification:** open thread A, start the fake agent in thread B and press `KEYCODE_HOME`. When B asks for approval, `cmd statusbar expand-notifications` and tap the alert: B opens. Repeat after killing the process: `device.sh adb root`, `kill -9` the app's PID, `device.sh adb unroot`. `am force-stop` does not work here, because it also removes the notifications. Repeat on the cover with the thread list open.
- **Lock screen:** set `settings put secure lock_screen_allow_private_notifications 0`, press `KEYCODE_SLEEP` before the agent asks, then `KEYCODE_WAKEUP`. The alert must not name the thread, agent or machine. Set the value back to 1.
- **Launcher intent:** `device.sh adb shell am start -n io.github.isac322.keep/.MainActivity --es session <key>`, warm and after a force-stop, must not open the thread or mark it as read. The key is `<core.id>/<herdr.tab>`, from `hc server status` and `hc get t1`.
- **Links:** print OSC 8 links with `printf '\033]8;;%s\033\\%s\033]8;;\033\\\n' <url> <text>`. Text that shows the target's host opens in one tap. Text that shows another host asks first and names the real host, also from a long press and with `\033[8m` concealed text in front. Read what opened from `device.sh adb logcat -d -s ActivityTaskManager:I`.
- **Dropped connection:** `device.sh adb shell 'svc wifi disable; svc data disable'`, then `enable` both. The thread shows "Offline", then reconnects by itself; type a fresh value.
- **Changed host key:** `stack.sh down`, `new-host-key`, `up`. The app must refuse and show both fingerprints.
- **No keepd:** `stack.sh run herdr-keepd stop`, then `device.sh restart`. **Settings → Machines** shows the machine online with the Keep features off. Start it again with `stack.sh run herdr-keepd serve --daemon` and check that the threads come back.
- **Key bar:** run a program in the thread that prints the raw bytes it reads, and press keys in every layout under **Settings → Key bar**. Deck shows its keys always, and its key pad opens from the button left of the input field. Current and Swipe grid show their keys only while the input field is focused. Rail / joystick is a rail on the wide display and a joystick on the cover.
- **Denied permissions:** revoke Nearby devices and notifications, then allow them again from the app.
- **Update:** install the new APK over the previous release with `device.sh adb install -r`. The key, machines and settings must survive.
- **Old Ed25519 key:** install an APK older than 0.4.0 that has the same signer, connect it, then install the new APK over it. The machine still connects and Machines says "Uses an old SSH key". After **Switch to fingerprint key**, `authorized_keys` has the new ECDSA key, lacks the Ed25519 one and keeps every other line.
- **Every run:** `device.sh adb logcat -b crash -c` before, `device.sh crashes` after. Expect 0.

## 6. Traps

- Folding turns one display off and locks the device. Wait about 4 seconds and unlock before judging a frame; `device.sh fold` does both.
- A fingerprint touch works only while a prompt is listening. Without the matching `finger remove 1`, which `device.sh finger` sends, the next touch may be ignored.
- One unlock lasts 5 minutes, so a missing prompt can be correct. `am force-stop` does not end that window.
- `input keyevent KEYCODE_BACK` first closes the keyboard and only then navigates. From a thread with no keyboard open it leaves the app, and the next launch starts at "Pick a thread".
- A black screenshot usually means that a secure window, such as the unlock prompt, is open. `device.sh labels` still reads it.
- After a copy, Android's clipboard overlay covers the lower left for some seconds and takes the taps there.
- App data is readable on this image after `device.sh adb root`. Run `device.sh adb unroot` afterwards: as root, `am start` can open activities that other apps cannot.
- `uiautomator dump` fails while something animates, and does not see text drawn on the terminal canvas. Read the terminal with `hc read`.
- `input text` cannot type Hangul or drive an IME. `TerminalInputTest` covers composition; check a real Korean keyboard by hand.
- `assembleRelease` without signing inputs writes `app-release-unsigned.apk`, which cannot be installed.
- A debug-signed and a release-signed APK cannot replace each other. Uninstalling to switch deletes the key.
- `-Pkeep.skipCore` silently reuses an old `.so`. Do not use it after changing `android/core`.
- The stack's `sshd` runs unprivileged and refuses Unix socket forwarding, so the app always reaches keepd through its `nc -U` fallback here. If you change the direct path, test it against a root `sshd` in a VM.
- An emulator key may report software storage. StrongBox needs a real phone.
- Restore what you change: font scale, `wm size`, `wm density`, rotation, app language, permissions.

## 7. Teardown

```bash
$q/stack.sh destroy   # stops this run's stack and emulator, then deletes KEEP_QA_DIR
```

Then check that no `sshd`, `hc`, `herdr-keepd` or `qemu-system` process of yours is left. Never run `hc server stop` or `herdr-keepd stop` outside `stack.sh run`: that stops your real sessions.

Report the APK version and hash, emulator image, posture, tiers run, resize counts, timings, crash count, and anything not tested.
