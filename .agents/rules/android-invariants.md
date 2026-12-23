---
description: "The 12 product invariants of Herdr Keep for Android, and the test or review that enforces each"
trigger: glob
globs: "android/**"
paths:
  - "android/**"
---

# Herdr Keep for Android: Invariants

Read [docs/ANDROID_PRD.md](../../docs/ANDROID_PRD.md) before you plan any change under `android/`. The owner's decisions there are as binding as the invariants here.

- If a request conflicts with an invariant, raise it with the owner before writing code.
- Changing an invariant, or weakening, skipping or deleting a test that enforces one, needs the owner's approval.
- Tests cannot judge all of 1, 3, 7 and 9. Check those in PR review, with wide and cover screenshots for every UI change; `preview.sh` in the [QA skill](../skills/herdr-keep-android-qa/SKILL.md) makes them without an emulator.
- Numbers, colors and key bar layouts are not invariants. Thresholds in the tests only catch large regressions.

| # | Invariant | Why |
|---|---|---|
| 1 | The terminal comes first: it gets space and attention before other UI, yet title, status and state actions stay reachable. | The terminal is where the work happens. |
| 2 | The inbox shows only what needs attention now. Collapsed, it shows unsettled and working threads only. | A list of everything hides what is waiting. |
| 3 | Same concepts as desktop Keep: the meaning, grouping and order of projects, threads and states match. Presentation may differ. | People switch between both all day. |
| 4 | Input reaches the real terminal immediately, character by character, so TUIs react to `/`, `?` and `#`. Hangul composition stays intact. | Agents open menus on a single key. |
| 5 | App UI (sidebar, keyboard, search, menus) never resizes the remote terminal. Only a real change of screen width, font or fit mode does, once. | A resize redraws the program, on the desktop too. |
| 6 | A past screen is never treated as live: previews show at once, but input goes only to the attached terminal. | Typing at an old screen can approve the wrong thing. |
| 7 | The sidebar is one object: it widens in place with the finger, reveals more, and covers the terminal instead of pushing it. | Moving content breaks the reader's place. |
| 8 | Terminal and app gestures do not conflict: scrolling or selecting never opens the sidebar, and selection and links are handled inside the terminal. | Reading output is the most common gesture. |
| 9 | Folded and unfolded are both first class: same features, and wide screens are not wasted on needless full-screen switches. | A foldable changes posture in the middle of a task. |
| 10 | State is legible and distinguishable in every theme: selection, category, notices. Machine marks appear only with two or more machines. | State is read at a glance; marks with one machine are noise. |
| 11 | The private key never leaves the device's secure hardware. (Phones without it: PRD C5.) One key serves all machines, and one authentication is reused for a while. A changed host key is never trusted automatically. | The key opens a shell on every machine. |
| 12 | No third party between the phone and the user's machines: no relay, and no usage collection without consent. | Terminals show source code and secrets. |

## Shared core

**Logic that would be the same on another platform MUST live in the Rust core (`android/core`). No exceptions for size, speed of delivery, or "Android is the only client today".** The app is a thin shell: it draws what the core decides and gives the core what only the platform has.

| MUST be in `android/core` | Stays in `android/app` |
|---|---|
| Protocols, JSON parsing, and the state built from daemon and core events | Compose screens, gestures, motion, theme |
| Merging machines, choosing routes, grouping projects | Localized text: the core holds no UI copy; the app passes in the words it needs |
| Order, shelves, marks, search, titles, numbering | Keystore, biometrics, storage of settings |
| Session commands and multi-step flows such as starting a thread | Network callbacks, services, showing notifications |
| Whether to alert, retry delays, and other policy | IME, key bar, terminal drawing |

- `scripts/check_parity.py` fails when a Kotlin file outside its short list handles JSON. It catches only the obvious cases; the rule covers all shared logic.
- Before you write Kotlin, ask: "Would an iOS app need this same rule?" If yes, write it in Rust, test it in Rust, and expose it through UniFFI.
- Never parse a daemon or herdr-core message in Kotlin, and never repeat a core rule there, not even for a preview or a test.
- When you touch shared logic that is still in Kotlin, move it to the core in the same change.
- Keep the core free of Android: no Android types, paths or wording in its API. Pass platform facts in as plain values.
- In review, shared logic in Kotlin blocks the merge. Only the owner can grant an exception, and it is recorded in the PRD.

## Enforcement

`(D)` runs only on a device or emulator, so CI does not run it. Everything else runs in the pull request checks.

| # | Tests | Review or device QA |
|---|---|---|
| 1 | `AppInvariantTest` | Review: does new UI take attention from the terminal? |
| 2 | `AppInvariantTest`, `AlertsTest` | |
| 3 | `protocol/session_list.golden.json`, checked by `shelves_match_desktop`, `search_matches_desktop` and `projects_match_desktop` in `android/core/src/list.rs` and by `tests/ui/session_list_golden.test.mjs` against the real desktop sidebar; `AppInvariantTest` | Review: names and meaning of states |
| 4 | `TerminalInputTest`, `AppInvariantTest`, `LiveEditTest` | A real Korean keyboard |
| 5 | `AppInvariantTest`, `ConnectionHandoverTest`, `TerminalGridPolicyTest`, `TerminalGridReportTest` | Resize counter in the QA skill |
| 6 | `TerminalInputTest`, `TerminalPreviewCacheTest` | Live-input check in the QA skill |
| 7 | `AppInvariantTest`, `SidebarGestureTest` | Review: motion and continuity |
| 8 | `AppInvariantTest`, `SidebarGestureTest`, `RemoteTextTest` | |
| 9 | `AppInvariantTest` | Review: use of the wide screen |
| 10 | `ThemeContrastTest`, `ThreadMarkTest`, `AppInvariantTest` | Review: new states in both themes |
| 11 | `only_the_pinned_host_key_is_trusted` in `android/core/src/ssh.rs`, `KeyUseTest` | `DeviceKeyTest` (D); fingerprint flows in the QA skill |
| 12 | `ThirdPartyTest` | Review: every new library, host or permission |

## Working with the tests

- Test the core's rules in `android/core`. Kotlin tests run the real core, built for the computer they run on, so they never repeat its rules.
- `AppInvariantTest` runs the real app on the JVM with Robolectric, at both widths, over a fake connection (`KeepAppHarness`). `ProductDecisionTest` does the same for the PRD. Extend them instead of adding an emulator test.
- While you change UI, look at it with `preview.sh` instead of an emulator. It asserts nothing and its daemon is fake, so it never replaces a test, and replaces device QA only for changes to wording or color values alone. Section 1 of the QA skill has the exact limits.
- To change grouping or order, change desktop first, then the shared case file, then Android. Where a decision in the PRD differs from desktop, the decision wins.
- Put `// Guards: S3, I5` directly above every test that guards a decision or an invariant. `scripts/check_parity.py` fails when a guard has no tagged test left.
- Break the behavior once and see the new test fail before you rely on it.
