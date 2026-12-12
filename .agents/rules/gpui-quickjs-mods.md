---
description: "Invariants, 3-layer UI SDK adapters, QuickJS zero-leak discipline, and Option B UI/theme contracts for mods and client SDK (mods/keep-*, src/keep_*.ts, layouts/, themes/, manifest.json)"
trigger: glob
globs: "mods/**,src/**,layouts/**,themes/**,manifest.json"
paths:
  - "mods/**"
  - "src/**"
  - "layouts/**"
  - "themes/**"
  - "manifest.json"
---

# QuickJS / GPUI Mods & Client SDK Rules

## 1. QuickJS Timers, Leaks & WebSocket Ownership
- Never call global `setTimeout`/`clearTimeout`/`setInterval` inside `mods/**`. Use `createViewScope(this, cx)` (`cx.timer.after` / `cx.sleep` / `scheduleSafeTimer`), check `isWindowVisible()` for display-only loops, and release every timer, `InputState`, `EditorState`, `FocusHandle`, `ScrollHandle`, and `FolderBrowserController` in `close()`. `bun test tests/ui` must pass with **0 leaked handles**.
- `keep-header` is the sole owner of `startDaemonSync` / `stopDaemonSync`, `keep.rpcOutbox`, and focus-retention timers; sidebar and overlays delegate RPCs via `keep.rpcActions`.
- Never reintroduce client `pane.split`/`pane.close` layout reconciliation. In `src/keep_client.ts`, reset `_writeChain` on write errors while keeping `!_retried` retry and `closeSocketWithTimeout(500)`.

## 2. 3-Layer UI SDK (`keep_ui_sdk.ts` -> `keep_ui.ts` -> `mods/*`) & Option B Style
- Bind all mod interactions strictly through shared `zed*` SDK adapters (`zedBtn`, `zedIconBtn`, `zedInteractive`, `zedRailRow`, `zedTab`, `zedListRow`, `zedDisclosureHeader`/`Body`, `zedVirtualList`, `zedReorderStrip`, `zedCodeEditor`, `zedMarkdownView`, `zedInlineEdit`, `zedScrollRegion`, `zedHoverGroup`, `zedParentScope`, `zedInertRegion`, `zedSwitch`, `zedSeg`, `zedStepper`, `zedInputBar`, `zedInputField`, `zedPopupFrame`, `zedDialogFrame`), never raw `.on_click`/`.on_*` handlers or manual `qa*` registration calls.
- Give every interactive control (`zedBtn`, `zedIconBtn`, `zedSwitch`, `createAction`) an explicit unique `id` and a non-empty `label` or `tip`/`tooltip` so UI Bridge snapshots and accessibility remain actionable (`assertTreeBridgeParity`).
- Enforce Option B (`0px` corners on chrome, panes, dialogs, popups, buttons, inputs, checkboxes; `rounded(2)` strictly for `zedPill`; `rounded_full()` for `zedSwitch`/dots/swatches; squircles only for project/agent icons). Separate surfaces via dynamic `C()` steps (`c.accentText` for text/icons) and `UI.fs*` / `hostCodeFont()`.

## 3. GPUI Layout, Scroll, Popups & Cross-File Parity
- Attach both a stable `.id(...)` and `.track_scroll(handle)` to scrollable containers. Use `.flex_initial().min_w(0).overflow_hidden()` + `flexTruncateText(..., { flex: false })` on content-hugging header titles and responsive guards at narrow widths (`compactSm` / `640px`).
- Use GPUI native transitions or `animatedReveal` (`on_size_change` divided by `settings().zoom`); never combine `shadow_*` with `.overflow_hidden()` on the same element.
- Fractional zoom: herdr-app scales every authored length by the zoom and GPUI rounds each one to device pixels on its own, so lengths that must meet only meet when layout derives them. Stack rows in flow instead of `top(i × h)`; size a box around flowed content with `measureHeight`/`measuredHeight`, never `rows × rowH`; anchor a floating element to its control (`top("100%")`), not a constant offset; center with flex, not a second inset; draw hairlines with `border_*(1)` (never `h(1)`/`w(1)` fills, which vanish at zoom 0.5 on 1x). Mouse positions, event bounds, and `on_size_change` are window pixels: divide by `hostZoom()` before mixing them with authored lengths or `ScrollHandle.offset()`, and scale lengths handed to window-pixel APIs (`popupAnchor`) by it.
- Reserve `overlay.modal: true` strictly for `keep-confirm`; declare `"frame": "none"` on all popups/dialogs, use `trackInputFocus(...)` and `capturePopupTriggerPress` for chained popups, and keep 100% EN/KO parity in `src/keep_i18n.ts` and `KeepSettings` + key lists aligned with `server/` (`scripts/check_parity.py`).
