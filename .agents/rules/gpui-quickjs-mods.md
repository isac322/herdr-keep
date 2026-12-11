---
description: "Invariants and Option B UI/theme contracts for Herdr QuickJS/GPUI mods (mods/keep-*, src/keep_*.ts, layouts/, themes/, manifest.json)"
globs:
  - "mods/**"
  - "src/**"
  - "layouts/**"
  - "themes/**"
  - "manifest.json"
paths:
  - "mods/**"
  - "src/**"
  - "layouts/**"
  - "themes/**"
  - "manifest.json"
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

## 6. Option B (Carbon-Style) Visual & Theme System

- **Corner radius boundaries**: Keep `0px` (`rounded(0)`) across all structure, panes (`layouts/keep.json` `pane.radius: 0`), dialogs, popups, buttons, inputs, checkboxes, and tracks. Reserve `rounded(2)` strictly for status/metadata pills via `zedPill` (never action buttons), `rounded_full()` for `zedSwitch`/status dots/swatches, and squircles only for `renderProjectIcon`/`renderAgentIcon`.
- **Tonal steps over borders**: Separate chrome and bands using `C()` surface steps (`canvas`→`chrome`→`surface`→`popover`→`raised`→`hover`/`selected`), not `border_1()`. Reserve `border_1()` for floating card/popup edges (`c.floatEdge` + top `c.rimTop`), checkboxes, swatch rings, and active pane focus.
- **Inputs & focus**: Build all text inputs with `zedInputBar` (composite bars) or `zedInputField` (bare inline fields) using `c.inputBg` by default (`quiet: true` uses transparent `#00000000` when unfocused for sidebar search and folder path; `invalid: true` uses `c.errorSurface` for invalid input like Snooze), `0px`, and `border_b(2)` in `c.focusBorder` (`c.error` when invalid). Always wrap `InputState` in `trackInputFocus(...)` (auto-notifies on focus/blur; `InputState` has no `is_focused()`).
- **Frameless overlays**: Declare `"frame": "none"` on every popup/dialog overlay in both `manifest.json` and `openOverlay`/`toggleAnchoredPopup`. Render popups in `zedPopupFrame` (zero `shadow_*`) and dialogs in `zedDialogFrame`.
- **Dynamic theme & typography**: Derive all colors from `C()` (`c.accentText` for text/icons, never `c.accent`; keep `"ring"` in every `themes/*.json` and register new `theme()` keys in `_paletteCacheKey`). Use `UI.fs*` and `hostCodeFont()` instead of numeric `text_size` or raw `hostSettings().font_family`.
- **Unified 3-layer UI SDK (`keep_ui_sdk.ts` → `keep_ui.ts` → `mods/*`)**: Every mod (`mods/keep-*/main.ts`) MUST bind interactive behaviors through shared `zed*` SDK adapters (`zedBtn`, `zedIconBtn`, `zedInteractive`, `zedTab`, `zedListRow`, `zedDisclosureHeader`, `zedDisclosureBody`, `zedVirtualList`, `zedReorderStrip`, `zedCodeEditor`, `zedMarkdownView`, `zedInlineEdit`, `zedScrollRegion`, `zedHoverGroup`, `zedParentScope`, `zedInertRegion`, `zedSwitch`, `zedSeg`, `zedStepper`, `zedInputBar`, `zedInputField`, `zedPopupFrame`, `zedDialogFrame`), never raw `.on_click` / `.on_mouse_down` / `.on_key_down` / `.on_hover` / `.on_item_click` / `.on_window_mouse_*` / `.on_mouse_down_out` / `.on_scroll_wheel` / `.on_action` calls or manual `qa*` registration helpers. Every `createAction` / `zedBtn` / `zedIconBtn` / `zedSwitch` control must carry an explicit `id`. (Layout-measurement `.on_size_change` callbacks remain outside interactive primitives.)
- **Host boundaries**: Keep `keep-toast` free of inner `border_1()` and preserve `keep-pane` (`0px` buttons + `zedPill`); host toast window chrome and native `terminal_menu` cannot be restyled from mods.
