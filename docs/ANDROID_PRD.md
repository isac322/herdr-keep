# Herdr Keep for Android: Product Requirements

What the app is for, what the owner has decided, and what was tried and rejected. Work in separate branches stays compatible by following this file.

- **Invariants** hold for every version. They live in [android-invariants.md](../.agents/rules/android-invariants.md) and are cited here as I1 to I12.
- **Decisions** (section 3) are the owner's choices for the current product. Follow them, even where a different design looks better or desktop differs.
- **Working defaults** (section 4) were chosen during implementation. Change them when there is a reason, and update this file in the same pull request.
- **Everything else is open.** Sizes, colors, timings, wording and internal structure can change without asking, as long as invariants and decisions hold.

To change a decision, ask the owner first. Then change this file, the code and its test in the same pull request, and quote the approval in the description. If two of these rules conflict, stop and ask; do not pick one.

## 1. Purpose

People who run several coding agents with herdr-keep leave the desk while agents keep working. The app lets them see which thread needs them, answer in the real terminal, and move on.

Two things decide whether it is good:

1. **The terminal and the agent TUI feel native.** If typing, scrolling or redrawing is rough, no other feature makes up for it.
2. **The inbox shows what to focus on now.** Handled things move out of sight. The value is moving threads between states, not browsing a list.

The first target is a foldable phone used mostly unfolded, with the cover screen fully usable (I9). Users connect to their own machines over a LAN or VPN.

## 2. Concepts

These come from desktop herdr-keep and keep their names and meaning (I3).

| Concept | Meaning |
|---|---|
| Machine | A computer reached over SSH that runs `herdr-core` and `herdr-keepd` |
| Project | A repository or folder; it can exist on several machines and in several worktrees |
| Thread | One agent or shell session in a project. Helpers it starts are tabs inside it |
| Needs you | Approval, input, failed, woke, or plan ready |
| Unsettled | Not yet handled: pinned and active threads |
| Working, Snoozed, Settled, Archived, Dormant | As on desktop |

The daemon owns thread state. The app never keeps its own version of it.

## 3. Decisions

"Test" means a test tagged with the ID guards it. "Review" means a person checks it in the pull request.

### Sidebar

| ID | Decision | Guard |
|---|---|---|
| S1 | In the default inbox the order is: pinned threads, a divider, then other unsettled threads. Those that need you come first, by urgency; the rest follow by most recent. Shelves sit at the bottom: Working, Snoozed, Settled. The sort setting and the by-project view stay available. | Test |
| S2 | Collapsed, it shows only pinned, unsettled and Working. Snoozed and Settled appear only when it is expanded. | Test |
| S3 | Every shelf starts closed, including Working. The app remembers what the user opens. A closed Working shelf shows as one icon with a count. *Desktop opens Working by default; this difference is intended.* | Test |
| S4 | On a wide screen the sidebar starts collapsed and stays the way the user leaves it, across restarts. | Test |
| S5 | Expanding widens the same column and each row gains detail. It always covers the terminal; there is no mode that docks it beside the terminal. | Test |
| S6 | A horizontal swipe opens and closes it from the terminal, from the sidebar itself, and from the empty screen with no thread open. | Test |
| S7 | Holding the right edge resizes it, and it follows the finger live. The edge has no visible handle and reserves no space: left and right padding match, and the collapsed column wastes no width. | Review |
| S8 | A row leads with the project icon; the agent icon comes second. | Test |
| S9 | The footer is one line. Expanded: settings, archive, add project, new thread. Collapsed: new thread only. There is no overflow menu, and machines are reached through settings. | Test |
| S10 | The cover screen has no collapsed column. A top bar and a swipe open the same sidebar as an overlay. | Test |

### Terminal and input

| ID | Decision | Guard |
|---|---|---|
| T1 | A visible input field sends each keystroke as it is typed; there is no compose-then-send mode. | Test |
| T2 | The user chooses *Fit to phone* or *Keep desktop size*. | Test |
| T3 | Text is selected in the terminal itself, without opening another window. URLs are links that open on tap. | Test |
| T4 | The user can customize the keys above the keyboard, including the size of each key, so that many fit on screen. Today the Deck and Current layouts are customizable and share one set of keys; see section 6. | Test |

### Screens and look

| ID | Decision | Guard |
|---|---|---|
| L1 | One slim line above the terminal holds the thread title, state and state actions. There are no app-style headers or bottom tabs. | Review |
| L2 | With two or more machines, the machine is prominent above the terminal by name and color, and quieter in the sidebar. | Test |
| L3 | Settings are grouped by category. On a wide screen the category list stays visible beside the open page; no page takes the whole screen. | Test |
| L4 | Menus are grouped by purpose with visible dividers and icons. Destructive actions come last. | Test |
| L5 | Motion explains a change of place or state: sidebar, shelves, sheets, row moves. Every touch gives immediate feedback. Decorative motion is out. | Review |
| L6 | The tone is dense and calm, like a code editor rather than a chat app. Color marks state, never decoration. | Review |
| L7 | The app offers the client settings of desktop Keep that make sense on a phone. Settings of `herdr-keepd` itself stay on the desktop. | Review |
| L8 | A new thread starts in one sheet: search or choose a project above, and tap an agent below, which starts it at once. Run location, machine and branch stay behind one button, and the open threads of the project are in reach. Every project remembers the machine used last, and every project folder on every machine remembers its own agent and run location. The branch is not remembered. | Test |

### Connection and alerts

| ID | Decision | Guard |
|---|---|---|
| C1 | The phone connects over SSH directly to `herdr-core` and `herdr-keepd`. Nothing extra is installed on a machine. | Review |
| C2 | The SSH key needs a fingerprint or the screen lock. One unlock covers connecting to several machines in a row. | Device QA |
| C3 | Background alerts are on by default: the app stays connected and notifies when a thread needs you or finishes. | Test |
| C4 | Android has its own versions and releases, independent of desktop. | Test |
| C5 | A phone without secure hardware still connects. The key stays in software-backed Android Keystore, and the Machines screen warns about it. *This is the one exception to I11.* | Review |

## 4. Working defaults

| ID | Default | Reason |
|---|---|---|
| W1 | Approvals are answered in the terminal; there are no Allow or Deny buttons. | The daemon does not report what a button would approve. |
| W2 | A recently seen thread shows its last screen while the live terminal attaches. | Switching threads feels immediate; I6 keeps it safe. |
| W3 | Alerts hide thread content on the lock screen. | Titles can reveal work. |
| W4 | On the cover, the top bar shows the title, state, a settle button and a count that opens the sidebar. The count shows how many threads need you, in the color and sign of the most urgent one; when none does, it shows how many are unsettled. | One bar covers S10 and L1, and what waits stays visible while a thread is open. |
| W5 | Desktop is the reference for grouping and order wherever section 3 says nothing. | I3 |
| W6 | Settling or snoozing the open thread from its own header or menu opens the next thread that needs you, or the focus home when none is left. Undo puts the thread back on the shelf it came from and returns to it. A failed action, or the menu of a row in the list, leaves the open thread in place. | Moving threads between states is the main job of the app (section 1), and the next one should not need a search. |
| W7 | While no thread is open, the session area is the focus home: the threads that need you in the order of S1, including working threads whose helper asks, then up to three recent unsettled threads. A thread whose helper asks opens at that helper. Without a live machine it shows the connection state and calls the rest the last known state. It is the empty state, not a screen or tab of its own. | What waits is visible as soon as the app opens (I2). A separate Inbox screen stays rejected (section 5). |
| W8 | An open shelf is as tall as its threads. When space runs out, the list above keeps its rows or 35% of the space (at least 168dp), and the open shelves share the rest: a short one takes only what it needs. | No free space is wasted, and what needs you stays in view. The shelves follow the same sharing rule as on desktop. |
| W9 | After a start, *Cancel* deletes the new thread without asking, restores what was remembered before, and returns to the thread that was open. What happens to its worktree follows the cleanup rules of the machine, as for every deleted thread. | One tap starts a thread (L8), so a wrong tap must be cheap. |
| W10 | The sheet opens at the project and machine of the open thread, else at the last start, else at the project used last. A place without a remembered start takes the agent of its latest thread, else of the last start anywhere, else Claude Code; it runs in a worktree unless the folder is known not to be a repository. A machine that goes offline stays selected. Agent buttons never change their order; the suggested one stands out. | The usual start needs no choice, and nothing starts somewhere the user did not see. |

## 5. Rejected directions

Do not bring these back without new evidence and the owner's approval.

| Direction | Why it was rejected |
|---|---|
| GPUI or a web view for the app | GPUI has no supported Android target, and the terminal needs native input and drawing. |
| Bottom tabs, or separate Inbox and Machines screens | Nearly all time is spent in the terminal, and tabs take space from it. |
| Large titles, cards, pills, floating buttons | They look like a chat app and compete with dense terminal text. |
| Hiding everything except the terminal | Too far the other way: title, state and actions became hard to find. |
| A list docked beside the terminal | It resized the terminal, which redraws the agent on the desktop too. |
| A second panel that pops out over a rail | It read as a different object. The rail itself must grow. |
| One form that asks for machine, project, agent, location and branch every time | Nothing was preselected or remembered, long project lists had no search, and rare choices took the space. |
| Agent icons first in the list | People look for the project, not the agent. |
| Drag guides or ghost lines instead of live movement | The sidebar itself must move with the finger. |
| Usage logs written without asking | The one that existed was a temporary debugging aid. Collection needs consent (I12). |

## 6. Open questions

Do not settle these in code; the owner decides.

- **Key bar layout.** Six layouts ship as a setting so that the owner can compare them in daily use: Deck, Current, Grid, Ring, Pills and Rail. Keep all of them working until one is chosen. Deck is the default meanwhile: its keys stay visible without the keyboard, and its key pad replaces the keyboard for running an agent.
- **A working thread whose helper needs approval.** It stays in Working, as on desktop, and the Working header shows the approval mark. The alternative is to move it to the top, because S1 puts threads that need you first.

## 7. Out of scope for now

- An iOS app. Logic it would share must already live in `android/core`; see "Shared core" in [android-invariants.md](../.agents/rules/android-invariants.md).
- Diff, file and pull request panels.
- A push server or any other relay (I12).
