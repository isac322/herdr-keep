---
name: herdr-keep-android-qa
description: >-
  Test Keep for Android (android/) on a foldable emulator against an isolated sshd, herdr-core and
  herdr-keepd: setup, onboarding, fingerprint, resize counting, thread-switch timing, screenshots,
  traps, test tiers, and teardown. Use before merging or releasing Android changes.
---

# Keep for Android QA

Never test against your real sessions. The app can type into terminals, end threads and edit `~/.ssh/authorized_keys`. Use an emulator and the isolated stack below, not a personal phone or your own `sshd`.

For readability, layout and accessibility reviews, use [mobile-hci-audit](../mobile-hci-audit/SKILL.md) on top of this setup.

## 1. Pick the tier

| Change | Run |
|---|---|
| Docs, comments | nothing on a device |
| `android/core` | Tier 1, plus the smoke test in section 3; Tier 2 if SSH, terminal or protocol behavior changed |
| Kotlin logic with unit tests | Tier 1 |
| `protocol/agents.json`, `src/icons` | Tier 1, then look at the sidebar and the new-thread sheet |
| UI, strings, themes | Tier 1 and 2: wide and cover, light and dark, English and Korean, font scale 1.3 |
| Terminal size, keyboard, sidebar, key bar | Tier 2 with the resize counter |
| Attach, reconnect, caching | Tier 2 with switch timing and the live-input check |
| Key, biometrics, host keys, permissions, manifest | Tier 2 from a clean install, plus the PIN-locked boot check |
| R8 rules, dependencies, AGP, release | All tiers on the signed release APK, installed over the previous release |

- **Tier 1 (no device):** the Android commands in `AGENTS.md`.
- **Tier 2 (emulator):** sections 2 to 5, on the flows the change touches and their neighbors.
- **Tier 3 (instrumented):** `device.sh instrumented`, never Gradle directly. It refuses anything but an emulator, other attached devices, and an AVD that has Keep installed, because Gradle uninstalls the app afterwards and that deletes its SSH key and settings. Use a separate AVD. `DeviceKeyTest` needs a screen lock and must run more than 5 minutes after the last unlock.

## 2. Toolchain and emulator

Use an arm64 host (Apple silicon or arm64 Linux with KVM): the APK contains only `arm64-v8a`. The build packages are listed in [android/README.md](../../../android/README.md#build). Add the emulator parts:

```bash
export ANDROID_HOME=$HOME/.cache/keep-android-sdk
export ANDROID_AVD_HOME=$ANDROID_HOME/avd
export ANDROID_NDK_HOME=$ANDROID_HOME/ndk/30.0.16248370
export PATH=$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH
mkdir -p "$ANDROID_AVD_HOME"
image="system-images;android-37.0;google_apis;arm64-v8a"
sdkmanager --sdk_root="$ANDROID_HOME" platform-tools emulator "$image"

echo no | avdmanager create avd -n keepfold -k "$image" -d pixel_10_pro_fold
# In $ANDROID_AVD_HOME/keepfold.avd/config.ini set:
#   hw.ramSize=4096
#   hw.keyboard=no      (otherwise the soft keyboard never opens)

emulator -avd keepfold -port 5580 -no-window -no-audio -no-boot-anim \
  -gpu swiftshader_indirect -no-snapshot-save
```

Run the emulator as a supervised background service. On this AVD the wide display is 2076x2152 and the cover is 1080x2364.

`scripts/device.sh` wraps the adb steps and refuses to run unless `ANDROID_SERIAL` is an emulator. Send every other adb command through `device.sh adb`, so that a connected phone is never touched:

```bash
export ANDROID_SERIAL=emulator-5580
q=.agents/skills/herdr-keep-android-qa/scripts
$q/device.sh prepare      # sets PIN 1111 and opens fingerprint enrollment
#                           enter the PIN and accept the consent screens
$q/device.sh enroll       # sends the touches; repeat until Settings says it is done
$q/device.sh adb install -r <apk>
$q/device.sh launch
```

## 3. Isolated stack

```bash
export KEEP_QA_DIR=$($q/stack.sh new)   # unique for this run; export it in every shell
$q/stack.sh up            # sshd on 127.0.0.1:42222, its own hc server and keepd
$q/stack.sh fingerprint   # what the app must show on first connection
$q/stack.sh run hc ls     # any hc or herdr-keepd command inside the stack
```

Each login and each `run` gets an empty environment with a private HOME under `$KEEP_QA_DIR`. `up` refuses a directory that `stack.sh new` did not create. Real agents have no credentials there, so use shells and fake agents. To test a `herdr-keepd` built from this branch, set `KEEP_QA_KEEPD=$PWD/server/target/debug/herdr-keepd` on `up`.

**Smoke test of the Rust core, without an emulator:**

```bash
key=$KEEP_QA_DIR/smoke_key
ssh-keygen -q -t ecdsa -b 256 -N '' -f "$key"
$q/stack.sh authorize "$(cat "$key.pub")"
KEEP_SMOKE_HOST=127.0.0.1 KEEP_SMOKE_PORT=42222 KEEP_SMOKE_KEY=$key \
  cargo run --manifest-path android/core/Cargo.toml --example smoke
```

**Onboarding:** the emulator reaches the host's loopback at `10.0.2.2`.

1. Allow the permission prompts. Tap **Show public key**, find the `ecdsa-sha2-nistp256 …` line in `device.sh labels`, and pass it to `stack.sh authorize`.
2. Enter host `10.0.2.2`, port `42222` and your user name, then connect.
3. Run `device.sh finger` while the unlock prompt is open.
4. Compare the fingerprint with `stack.sh fingerprint`, then tap **Trust and connect**.
5. Create a thread: **New thread**, Scratch, Shell. `stack.sh run hc ls` shows its address, such as `t1`.

**Fake agent**, for the working, approval and done states. Save it as `$KEEP_QA_DIR/home/fake-agent.sh` and start it with `stack.sh run hc send t1 'sh ~/fake-agent.sh'`:

```sh
printf '\033]7501;state=working:app=claude\033\\'; sleep 15
printf '\033]7501;state=blocked:app=claude:kind=permission\033\\'
echo 'Allow edit to README.md? (y/n)'; read ans
printf '\033]7501;state=done:app=claude\033\\'; echo "got: $ans"; sleep 600
```

For a helper tab, run `hc run --bg --name helper -- sleep 900` *inside* the thread's terminal, so that it gets a parent.

## 4. Drive and measure

**Tap by label, not by coordinate:** `device.sh labels`, `device.sh tap 'Settings'`. For swipes and long presses, send `input motionevent DOWN`, `MOVE` and `UP` in a single `device.sh adb shell` call.

**Prove that input is live.** The app shows a cached frame while it attaches, so a screenshot does not prove a connection. Type a fresh value in the app, then read it on the host:

```bash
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

**Time thread switches.** Fill the top of two shell threads with a solid color each. Then find the tap point of each thread in the collapsed sidebar and run the timer:

```bash
$q/stack.sh run hc send t1 "clear; printf '\\033[48;2;10;220;20m%200s\\033[0m\\n' ''"
$q/stack.sh run hc send t2 "clear; printf '\\033[48;2;210;10;210m%200s\\033[0m\\n' ''"
$q/switch-timer.py --display "$($q/device.sh display)" --a 68,449 --b 68,588
```

Report the first round (cold) apart from the warm ones, and compare two builds only on the same emulator, posture and threads. The timer sees cached frames too, so also run the live-input check. For frame accuracy, use `device.sh adb shell screenrecord --display-id <id>` and count frames.

**Screenshots:** `device.sh shot out.png` captures the display that is on. A foldable has two displays. Plain `screencap` can pick the wrong one, and it prints a warning into the PNG data.

## 5. Flows that are easy to miss

- **Fold and unfold** with a thread open: `device.sh fold`, `device.sh unfold`. The thread stays open, and the PTY resizes once.
- **PIN-locked boot:** `device.sh adb reboot`, and do not unlock. The app must not run or crash before the first unlock. Then run `device.sh unlock` and `launch`, and check that it asks for the key once and reconnects.
- **Expired key:** wait 5 minutes, send the app to the background and restart the stack (`down`, `up`). Expect the "Unlock Keep to reconnect" notification and no prompt.
- **Changed host key:** `stack.sh down`, `new-host-key`, `up`. The app must refuse and show both fingerprints.
- **No keepd:** `stack.sh run herdr-keepd stop`, then reconnect. The machine is online with Keep features off.
- **Denied permissions:** revoke Nearby devices and notifications, then allow them again from the app.
- **Update:** install the new APK over the previous release with `device.sh adb install -r`. The key, machines and settings must survive.
- **Every run:** `device.sh adb logcat -b crash -c` before, `device.sh crashes` after. Expect 0.

## 6. Traps

- Folding turns one display off and locks the device. Wait about 4 seconds and unlock before judging a frame; `device.sh fold` does both.
- A fingerprint touch works only while a prompt is listening. Without the matching `finger remove 1`, which `device.sh finger` sends, the next touch may be ignored.
- One unlock lasts 5 minutes, so a missing prompt can be correct. `am force-stop` does not end that window.
- `input keyevent KEYCODE_BACK` first closes the keyboard and only then navigates.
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
$q/stack.sh destroy                  # stops the stack, then deletes only a directory it created
$q/device.sh adb emu kill
avdmanager delete avd -n keepfold    # only if you created it for this run
```

Then check that no `sshd`, `hc`, `herdr-keepd` or `qemu-system` process of yours is left. Never run `hc server stop` or `herdr-keepd stop` outside `stack.sh run`: that stops your real sessions.

Report the APK version and hash, emulator image, posture, tiers run, resize counts, timings, crash count, and anything not tested.
