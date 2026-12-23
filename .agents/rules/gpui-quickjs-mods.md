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

See [docs/UI_FRAMEWORK.md](../../docs/UI_FRAMEWORK.md) for the complete 3-layer UI SDK, `zed*` adapter reference, and `tests/ui` cookbook.

## 1. QuickJS Timers, Leaks & WebSocket Ownership
- Never call global `setTimeout`/`clearTimeout`/`setInterval` inside `mods/**`. Route timers through `createViewScope(this, cx)` (`cx.timer.after` / `cx.sleep` / `scheduleSafeTimer`), and pause display/watch loops via `isWindowVisible()` (never pause `keep-header` sync loop, outbox flush, reconnects, or notifications).
- Release every timer, `InputState`, `EditorState`, `FocusHandle`, `ScrollHandle`, `FolderBrowserController`, and `watchFolder` subscription inside `close()`. `bun test tests/ui` must pass with **0 leaked handles**.
- `keep-header` is the sole owner of `startDaemonSync` / `stopDaemonSync`, `keep.rpcOutbox` (`_outboxFlushToken`), and focus-retention timers; sidebar and overlays delegate RPCs via `keep.rpcActions`.
- Never reintroduce client `pane.split`/`pane.close` layout reconciliation. In `src/keep_client.ts`, reset `_writeChain` on write errors while keeping `!_retried` retry and `closeSocketWithTimeout(500)`.

## 2. 3-Layer UI SDK (`keep_ui_sdk.ts` -> `keep_ui.ts` -> `mods/*`) & Option B Style
- Every mod (`mods/keep-*/main.ts`) must bind `this._scope = createViewScope(this, cx, { modName: "keep-*" })`, wrap its rendered root in `withFrameSnapshot(..., this._scope)`, and import SDK helpers via `keep_core.ts`.
- Bind all interactive controls strictly through `zed*` adapters (`zedBtn`, `zedIconBtn`, `zedInteractive`, `zedRailRow`, `zedTab`, `zedListRow`, `zedDisclosureHeader`/`zedDisclosureBody`, `zedVirtualList`, `zedReorderStrip`, `zedCodeEditor`, `zedMarkdownView`, `zedScrollRegion`, `zedHoverGroup`, `zedParentScope`, `zedInertRegion`, `zedSwitch`, `zedSeg`, `zedStepper`, `zedInputBar`, `zedSearchBar`, `zedInputField`, `zedCheckbox`, `zedTile`, `zedMenuRow`, `zedSectionHead`, `zedPopupFrame`, `zedDialogFrame`)—never raw `.on_*` handlers (layout-only `.on_size_change` is permitted) or manual `qa*` calls.
- Give every `zedIconBtn`, `zedBtn`, `zedSwitch` (`opts.label`), and `createAction` an explicit unique `id` and non-empty `label`/`tip`/`tooltip`; compose new `zed*` adapters around `definePrimitive` + `prim.invoke(..., { source: "user" })` and group nested sub-controls inside `zedParentScope(...)`.
- **Option B (`0px`) & Tonal Surface System**: Keep `0px` corners across chrome, panes (`pane.radius: 0`), dialogs, popups, buttons, inputs, checkboxes, and tracks (`rounded(2)` strictly for `zedPill`; `rounded_full()` for `zedSwitch`/dots/swatches; squircles only for project/agent icons). Separate chrome via `C()` tonal steps (`canvas`->`chrome`->`surface`->`popover`->`raised`->`hover`/`selected`): `segOn` with a 2px `selRail` bottom line and `segText` (`chosenLook`) is the chosen segment or chip, `selected` with `accentText` is a chosen tile, `selected` with the 3px `selRail` line is a list's current item, and `hover` is the cursor, the pointer or an open trigger. Keep `border_1()` strictly for `c.floatEdge`/`c.rimTop`, checkboxes, swatch rings, the solid popup edge (`c.borderStrong`, popups carry no shadow), active pane focus, and the 2px keyboard focus outline. The adapters draw that outline as an overlay in `c.focusBorder`, or in the fill's own text color (`c.solidFg`, `c.errorFg`) on primary and danger buttons, and outside the track of a `zedSwitch` or `zedCheckbox`.
- **Keyboard in frames**: `zedDialogFrame`/`zedPopupFrame` own Tab and Shift+Tab for the enabled controls built inside them, in build order (`zedFocusOrder` changes it). Pass the view's `overlay` to `createViewScope`, which creates the focus ring. A mod that needs Tab itself passes `claimTab: true`.
- **Inputs, Typography & Themes**: Build inputs with `zedInputBar`/`zedInputField` (`quiet: true`, `invalid: true`) and list search fields with `zedSearchBar`, on an input from `newTextInput({ placeholder, value }, focusOpts)`. The adapters draw the fill and an overlaid bottom line (1px `c.fieldLine` at rest, 2px `c.focusBorder`/`c.error`; none on a quiet field at rest), so a field never looks like a button; pass `onChrome: true` for a field on `chrome`. `zedDialogFrame` keeps one top edge for every dialog; only confirmations pass `centered: true`, and a leading icon stays while there is text. Use `c.accentText` for text/icons, keep `"ring"` in every `themes/*.json`, remember that the host paints placeholders in the theme's `muted` (secondary text is `text_muted`), register new theme keys in `_paletteCacheKey`, and use `UI.fs*` + `hostCodeFont()`. Keep `keep-toast` free of inner `border_1()`; host toast chrome and native `terminal_menu` cannot be restyled from mods.

## 3. GPUI Layout, Scroll, Popups & Cross-File Parity
- Attach both a stable `.id(...)` and `.track_scroll(handle)` to scrollable containers. Never put `.flex_1()` on `hdr-thread-title-btn`; use `.flex_initial().min_w(0).overflow_hidden()` + `flexTruncateText(..., { flex: false })`, switch `hdr-project-crumb` at `compactSm`/`640px`, and keep `<960px` panel/sidebar collapse bidirectional.
- Use GPUI native transitions or `animatedReveal` (`on_size_change` divided by `settings().zoom`); never combine `shadow_*` (`zedFloatCard`) with `.overflow_hidden()` on the same element.
- Fractional zoom: herdr-app scales every authored length by the zoom and GPUI rounds each one to device pixels on its own, so lengths that must meet only meet when layout derives them. Stack rows in flow instead of `top(i × h)`; size a box around flowed content with `measureHeight`/`measuredHeight`, never `rows × rowH`; anchor a floating element to its control (`top("100%")`), not a constant offset; center with flex, not a second inset; draw hairlines with `border_*(1)` (never `h(1)`/`w(1)` fills, which vanish at zoom 0.5 on 1x). Mouse positions, event bounds, and `on_size_change` are window pixels: divide by `hostZoom()` before mixing them with authored lengths or `ScrollHandle.offset()`, and scale lengths handed to window-pixel APIs (`popupAnchor`) by it.
- An overlay mod reads its props through `overlayProps(this, initial)`, never `props()`: in a task, a timer or after an `await` the host's `props()` can answer for another mod. A menu closes before it runs the picked action and never waits for the result.
- Reserve `overlay.modal: true` strictly for `keep-confirm`; declare `"frame": "none"` on all popups/dialogs, use `capturePopupTriggerPress` for chained popups, keep Sidebar `Escape` clearing search/focus back to `pane.focus`, keep `FolderBrowserController` synchronous (`notify()` + `cwdValid`) and `keep-diff` loading explicit (never flash `"Clean"` in flight), and preserve 100% EN/KO `src/keep_i18n.ts` + `KeepSettings` parity (`scripts/check_parity.py`).
