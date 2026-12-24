# herdr-keep UI SDK, Testing & Live Bridge Guide

All 26 `keep-*` mods share one 3-layer UI architecture: headless behavior/gating primitives in `src/keep_ui_sdk.ts`, Option B GPUI adapters in `src/keep_ui.ts`, and views under `mods/keep-*` importing them via `src/keep_core.ts`.

## 1. 3-Layer UI SDK (`keep_ui_sdk.ts` -> `keep_ui.ts` -> `mods/*`)

```text
Layer 1: src/keep_ui_sdk.ts   (13 headless primitives via definePrimitive: state + api + allow)
   createAction | createToggle | createSelection | createDisclosure | createTextField | createOverlay
   createHoverReveal | createVirtualList | createReorder | createContextMenu | createInlineEdit
   createCodeEditor | createStepper
        |
Layer 2: src/keep_ui.ts       (Option B GPUI adapters + QA node registration + single invoke path)
   zedBtn / zedIconBtn / zedSwitch / zedSeg / zedStepper / zedInputBar / zedSearchBar / zedInputField / zedPill
   zedMenuRow / zedMenuList / zedMenuSep / zedSectionHead / zedEmpty / zedCheckbox / zedConfirm / zedVRule
   zedInteractive / zedRailRow / zedTab / zedTabStrip / zedListRow / zedDisclosureHeader / zedVirtualList
   zedReorderStrip / zedCodeEditor / zedMarkdownView / zedScrollRegion
   zedPopupFrame / zedDialogFrame   +   zedHoverGroup / zedDisclosureBody / zedInertRegion / zedParentScope
        |
Layer 3: mods/keep-*/main.ts  (bind scope in init, wrap render, import adapters via keep_core.ts)
```

### Adding or Extending Controls & Primitives
- **In `mods/*`**: Initialize `this._scope = createViewScope(this, cx, { modName: "keep-*" })` in `init()` and release it in `close()`. Wrap the rendered element tree with `withFrameSnapshot(() => ..., this._scope)`.
- **Explicit metadata**: Pass a unique `id` and non-empty `label`/`tip`/`tooltip` on every `zedIconBtn`, `zedBtn`, `zedSwitch` (`opts.label`), and interactive `zed*` wrapper. Use `zedParentScope(parentId, ...)` when nesting sub-actions inside a row/card.
- **One accent line**: Only the text field with keyboard focus draws an accent line. `zedSeg`, `chosenLook`, `zedTab`, `activeRowLook` and `zedMenuRow` mark the chosen or active item with fill and label color; `zedSeg({ plain: true })` also drops the track, for a form where another control leads.
- **Full bleed**: Controls in a bar are flush (`flush: true`): they fill its height and touch each other and its edges. `zedDlgFoot`, `zedDlgHead`, `zedNotice`, `zedTabStrip` and `zedSearchBar` take their end controls as an element or an array and add no padding around them. Only text keeps `UI.inset`. `zedDlgHead` and `zedDlgFoot` are `UI.modalBarH` tall; a popup passes `h: UI.dlgHeadH` or `h: UI.dlgFootH`.
- **Single execution path**: User clicks/keys and QA `ui.instance.act` both execute `prim.invoke(action, payload, { source: "user" | "agent", allowConfirm, revealHover })`, keeping disabled/confirm/allow guards identical across humans and agents.
- **New primitive skeleton** (only when none of the 13 primitives fit):
  ```ts
  export const createMyWidget = definePrimitive<MyProps, MyState, MyApi>({
    name: "my_widget",
    role: "custom",
    state: (p) => ({ enabled: p.enabled ?? true, confirmRequired: p.confirmRequired ?? false }),
    allow: (action, payload, state, meta, props) => /* optional gate */,
    api: ({ props, get, set }) => ({ doThing() { /* state mutation */ } }),
    actions: () => ["click"],
    dispatch: (action, _payload, { api }) =>
      action === "click" ? { handled: true, result: api.doThing() } : { handled: false },
  });
  ```

## 2. In-Process Dual-Channel UI Tests (`tests/ui/`)

Run `bun run build` first (`tests/ui/driver.mjs` loads built JS from `dist/`), then run `bun test tests/ui` (must exit with **0 leaked handles**).

```js
import { afterEach, describe, test } from "bun:test";
import { assertTreeBridgeParity, createUiDriver } from "./driver.mjs";

let activeDrv = null;
afterEach(() => { activeDrv?.dispose({ checkLeaks: true }); activeDrv = null; });

describe("my feature", () => {
  test("renders, stays in parity, and handles bridge actions", async () => {
    const drv = createUiDriver({ qaBridge: true, virtualClock: true });
    activeDrv = drv;
    drv.seedWorkspace(); // preserves keep.ui_bridge.enabled when qaBridge is true
    const m = await drv.mountReady("keep-sidebar"); // awaits microtasks so transport attaches BEFORE render()
    const frame = m.render();                       // frame supports .has(), .find(), .text(), .click(), .tree
    const snap = await m.snapshot();
    assertTreeBridgeParity(frame, snap);
    const res = await m.act({ id: "some-btn", action: "click" });
  });
});
```

### Common Test Pitfalls
- **Async bridge attach**: `view.init()` connects `InMemoryQaTransport` asynchronously—use `await drv.mountReady(...)` before `m.render()`, otherwise `m.snapshot()`/`m.act()` rejects loudly (`renderEpoch === 0` or unconnected transport).
- **Virtual time**: Always pass `virtualClock: true` and use `await drv.clock.advance(ms)` for timers/debounces `> 500ms` (never real sleeps).
- **Layout visibility**: `drv.resetLayout({ panelTab: "files" })` controls active panel tabs before rendering right-panel mods.
- **Multi-mount props**: Calling `drv.mount()`/`drv.mountReady()` overwrites `drv.host.props` for the latest view; re-set or inspect `m.props` if mounting multiple views in one test.
- **Public frame helpers**: Use `frame.has(id)`, `frame.find(id)`, `frame.props(id)`, `frame.text()`, `drv.findById(frame, id)` (driver helpers unwrap `{ tree }`), avoiding raw `._meta` coupling where possible.

## 3. Live UI Bridge: 3-Gate Opt-In & `herdr-keepd ui` CLI

The live UI Bridge is **triple opt-in** and stripped from release production binaries:
1. **Compile gate**: Debug builds include `ui-bridge` automatically (`cfg(any(debug_assertions, feature = "ui-bridge"))`); `--release` excludes it unless `--features ui-bridge` is passed.
2. **Daemon gate**: Start `herdr-keepd serve --ui-bridge` or set `HERDR_KEEP_UI_BRIDGE=1`.
3. **Client install gate**: Run `python3 scripts/install.py --qa-bridge ...` from a built checkout so the mods are installed from `dist/bundle-qa`, which includes the bridge (`keep-header` enables `keep.ui_bridge.enabled` when `herdr-keepd` advertises `"ui-bridge"` in `welcome`).

```bash
# Inspect and drive live mounted GPUI mods (same flags on `qa-helper ui ...` inside Docker QA)
herdr-keepd ui instances
herdr-keepd ui snapshot --instance keep-header --all-items
herdr-keepd ui query --role button --text-contains "Settle"
herdr-keepd ui act --instance keep-header --id hdr-panel-toggle --action click
herdr-keepd ui act --ref keep-sidebar@v3:sb-del-1 --action click --reveal-hover --allow-confirm
herdr-keepd ui wait --instance keep-settings --expect-id set-nav-storage --quiet-ms 250
herdr-keepd ui events --limit 50
```

Common actionability errors returned by `ui.instance.act`: `INVALID_PARAMS`, `STALE_REF`, `NODE_NOT_FOUND`, `NODE_INERT`, `NODE_COLLAPSED`, `NODE_NOT_VISIBLE`, `NOT_VISIBLE_UNTIL_HOVERED` (retry after `hover` or `--reveal-hover`), `NODE_DISABLED`, `CONFIRM_REQUIRED` (retry with `--allow-confirm`), `UNSUPPORTED_ACTION`.
