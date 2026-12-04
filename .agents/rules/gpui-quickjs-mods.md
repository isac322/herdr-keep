---
description: "Invariants and runtime pitfalls for Herdr QuickJS/GPUI mods (mods/keep-*, src/keep_*.ts, layouts/, themes/)"
globs:
  - "mods/**"
  - "src/**"
  - "layouts/**"
  - "themes/**"
paths:
  - "mods/**"
  - "src/**"
  - "layouts/**"
  - "themes/**"
---

# QuickJS / GPUI Mods & Client SDK Rules

## 1. QuickJS Timers & Zero-Leak Resource Discipline

- **Never call global `setTimeout` inside mods.** Route timers through `createViewScope(this, cx)` / `bindModTimerContext` (`cx.timer.after` / `cx.sleep`) and `scheduleSafeTimer` (guards against `0ms` spin loops and re-delegates to live providers).
- Release every timer, `InputState`, `EditorState`, `FocusHandle`, `ScrollHandle`, `FolderBrowserController`, and `watchFolder` subscription inside `close()`.
- Pause work only the window shows (display ticks, watch-driven reloads) with `isWindowVisible()` from `src/keep_core.ts`, checked in the timer or loop, and resume from `render` (herdr-app re-renders mods that read `window()` when it shows again). Never pause the `keep-header` sync loop, outbox flush, reconnects, or notifications.
- `bun tests/test_ui_interactions.mjs` (after `bun run build`) must pass with **0 leaked handles**.

## 2. Single WebSocket Owner (`keep-header`) & `KeepClient`

- **`keep-header` is the sole owner** of persistent `startDaemonSync` / `stopDaemonSync`, `keep.rpcOutbox` (`_outboxFlushToken`), and focus-retention timers.
- `keep-sidebar` and popup/dialog mods delegate lifecycle RPCs via shared IPC (`keep.rpcActions`) rather than opening duplicate persistent sync loops.
- Never reintroduce client-side `pane.split` / `pane.close` dormant pane reconciliation or offline layout fallbacks—the daemon owns layout mutations via CAS.
- In `src/keep_client.ts`, reset `_writeChain` on socket/write failure outside `_enqueueWrite` (`request().catch`) while preserving single-retry `!_retried` behavior and `closeSocketWithTimeout(500)` on teardown/reload.

## 3. GPUI Scroll, Header Sizing & Narrow Layouts

- **Scroll stability**: Every `overflow_y_scrollbar()` or `overflow_x_scrollbar()` container that re-renders dynamic content MUST attach a stable `.id(...)` AND `.track_scroll(handle)` (`ScrollHandle`, released in `close()`). Anonymous scroll containers lose GPUI state identity and reset scroll offset to `0` whenever child/sibling counts change.
- **Content-hugging header elements**: Never put `.flex_1()` on content-hugging buttons like `hdr-thread-title-btn`; use `.flex_initial().min_w(0).overflow_hidden()` with `flexTruncateText(..., { flex: false })`.
- **Narrow-width starvation guards**: At narrow widths (`compactSm` / `640px`), switch project crumbs (`hdr-project-crumb`) from `.flex_none()` to `.flex_initial().min_w(...)` and hide secondary pills (such as the branch pill) so the thread title never collapses to `0px`. Keep `< 960px` zoom-adjusted panel/sidebar auto-collapse bidirectional.

## 4. Native GPUI Animations, Shadows & Z-Order

- Use GPUI native transitions (`.transition(...)`, `.spring(...)`, `.loop(...)`, `.spin(...)`)—never manual redraw timer loops.
- **Variable-height conditional reveals**: Use the `animatedReveal` pattern (see `mods/keep-settings/main.ts`) for sections that appear/disappear on toggle: wrap in an always-mounted `.id(...)` + `.overflow_hidden()` container and measure inner height via `on_size_change` (always dividing measured pixels by `settings().zoom`) so first expansion animates smoothly from `h(0)` without clipping.
- **Never combine `shadow_*` (`zedFloatCard`) and `.overflow_hidden()` on the same element**, or drop shadows clip cleanly off at the border.

## 5. Modals, Popups, Focus & i18n Parity

- Reserve `overlay.modal: true` strictly for `keep-confirm`; regular dialogs must use frameless non-modal `zedDialogFrame` with `_scope.spawn`.
- Guard chained popup buttons with `capturePopupTriggerPress` so child popups do not close immediately when switching triggers.
- Sidebar search `Escape` handling (`KeepSidebar`) must clear filter/search state across stages and restore active terminal focus via `pane.focus`.
- Keep `FolderBrowserController` scoped with synchronous `notify()` and `cwdValid` checks before submission. Keep `keep-diff` loading state explicit—never flash `"Clean"` while a diff fetch is in flight.
- Maintain 100% EN/KO key parity in `src/keep_i18n.ts` with zero unused translation keys or SVG icons (`src/icons/`).
