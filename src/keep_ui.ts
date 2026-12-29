// Shared UI kit, palette tokens, layout helpers, and View lifecycle primitives for all keep-* mods.
// Authoritative copy: src/keep_ui.ts (synced into each mods/keep-* folder by scripts/install.py).

import { div, svg, View } from "gpui-kit";
import type {
  AsyncContext,
  ClickEvent,
  Color,
  Context,
  Element,
  Entity,
  FocusHandle,
  KeyEvent,
  MouseButtonEvent,
} from "gpui-kit";
import {
  h_flex,
  v_flex,
  Input,
  Editor,
  TextView,
  Scrollbar,
  v_virtual_list,
  InputState,
  type EditorState,
  type ScrollHandle,
} from "gpui-base";
import { settings as hostSettings, theme, shared, setShared, checking, nextCommand } from "herdr";
import { normalizeLocale, translate, type Locale } from "./keep_i18n.ts";
import { scheduleSafeTimer, setDefaultTimerProvider, registerLiveTimerResolver } from "./keep_client.ts";
import {
  createAction,
  createToggle,
  createSelection,
  createDisclosure,
  createTextField,
  createOverlay,
  createVirtualList,
  createReorder,
  createCodeEditor,
  createStepper,
  definePrimitive,
} from "./keep_ui_sdk.ts";
import type {
  KeepCx,
  NormalizedKey,
  QaBridgePeerMeta,
  QaBridgeSessionLike,
  QaBridgeViewOpts,
  QaFrameCollector,
  QaNodeRole,
  ThemePalette,
  TimerProvider,
  UiActionMeta,
  UiAllowFn,
  UiPrimitiveInstance,
  ViewScope,
} from "./keep_types.ts";

export interface FrameSnapshot {
  shared: Map<string, unknown>;
  hasHostSettings: boolean;
  hostSettings: Record<string, any> | null;
  hasTheme: boolean;
  theme: Record<string, any> | null;
  palette: ThemePalette | null;
  locale: Locale | null;
  raw: Record<string, any>;
  core: Record<string, any>;
}

interface QaScopeSlot {
  view: Record<string, any> | null | undefined;
  cx: KeepCx | Record<string, any> | null | undefined;
  opts: QaBridgeViewOpts;
  session: QaBridgeSessionLike | null;
  loading: boolean;
  missing: boolean;
  closed: boolean;
  notifyPending?: boolean;
  notifyTask?: { cancel?: () => void } | null;
}

let _frameSnap: FrameSnapshot | null = null;
let _qaFrame: QaFrameCollector | null = null;

/** One enabled control or input that Tab reaches inside a dialog or popup frame. */
interface FocusStop {
  id: string;
  activate: ((cx: Context) => void) | null;
  input: InputState | null;
  order: number;
}

/**
 * Keyboard order of one dialog or popup. The frame keeps the real keyboard focus, so Escape and the
 * mod's own keys always work and a button needs no `FocusHandle` to create or release; `focusedId`
 * names the control that shows the outline and takes Enter and Space.
 */
interface FocusRing {
  stops: FocusStop[];
  pending: Map<string, FocusStop>;
  focusedId: string | null;
  at: number;
  /** Above 0 inside inert regions, collapsed bodies and virtual rows, which Tab skips. */
  muted: number;
  /** Set by `zedFocusOrder` for the controls built inside it. */
  order: number;
}

const _focusRings = new WeakMap<ViewScope, FocusRing>();
let _ring: FocusRing | null = null;
let _qaPokeSeq = 0;
const _qaSlots = new Map<ViewScope, QaScopeSlot>();

function qaNowMs(): number {
  const perf = (globalThis as { performance?: { now?: () => number } }).performance;
  return perf && typeof perf.now === "function" ? perf.now() : Date.now();
}

function qaTaskOptions(slot: QaScopeSlot): { owner: unknown } | undefined {
  return slot.view ? { owner: slot.view } : undefined;
}

function scheduleQaTimerAfter(
  timerAfter: (ms: number, cb: (cTimer: Record<string, any>) => void, opts?: { owner: unknown }) => any,
  cb: (cTimer: Record<string, any>) => void,
  taskOpts: { owner: unknown } | undefined
): any {
  if (!taskOpts) return timerAfter(0, cb);
  try {
    return timerAfter(0, cb, taskOpts);
  } catch {
    return timerAfter(0, cb);
  }
}

function spawnWithQaOwner(
  spawnFn: (fn: (cAsync: Record<string, any>) => Promise<void> | void, opts?: { owner: unknown }) => any,
  fn: (cAsync: Record<string, any>) => Promise<void> | void,
  taskOpts: { owner: unknown } | undefined
): any {
  if (!taskOpts) return spawnFn(fn);
  try {
    return spawnFn(fn, taskOpts);
  } catch {
    return spawnFn(fn);
  }
}

function notifyQaSlot(slot: QaScopeSlot): void {
  if (slot.closed) return;
  const cAny = slot.cx as Record<string, any> | null | undefined;
  if (!cAny) return;
  const taskOpts = qaTaskOptions(slot);
  let notified = false;
  if (typeof cAny.notify === "function") {
    try {
      cAny.notify();
      notified = true;
    } catch {}
  }
  let timerScheduled = Boolean(slot.notifyPending);
  if (typeof cAny.timer?.after === "function") {
    if (!slot.notifyPending) {
      slot.notifyPending = true;
      try {
        slot.notifyTask = scheduleQaTimerAfter(
          (ms, cb, opts) => cAny.timer.after(ms, cb, opts),
          (cTimer: Record<string, any>) => {
            slot.notifyPending = false;
            slot.notifyTask = null;
            if (slot.closed) return;
            try {
              cTimer?.notify?.();
            } catch {}
          },
          taskOpts
        );
        timerScheduled = true;
      } catch {
        slot.notifyPending = false;
        slot.notifyTask = null;
      }
    } else {
      timerScheduled = true;
    }
  }
  if (!notified && !timerScheduled && typeof cAny.spawn === "function") {
    try {
      spawnWithQaOwner(
        (fn, opts) => cAny.spawn(fn, opts),
        async (cAsync: Record<string, any>) => {
          if (slot.closed) return;
          try {
            cAsync?.notify?.();
          } catch {}
        },
        taskOpts
      );
    } catch {}
  }
  // Wake stack/inactive child views (e.g. panel-body) in live herdr-app QA sessions
  // where view-local cx.notify() without an X11 event does not schedule an immediate redraw.
  if (!slot.opts.qaTransport && typeof setShared === "function") {
    try {
      setShared("keep.ui_bridge.poke", ++_qaPokeSeq);
    } catch {}
  }
}

function spawnQaSlot(slot: QaScopeSlot, fn: (cAsync: Record<string, any>) => Promise<void> | void): any {
  if (slot.closed || typeof fn !== "function") return null;
  const cAny = slot.cx as Record<string, any> | null | undefined;
  const taskOpts = qaTaskOptions(slot);
  if (cAny && typeof cAny.spawn === "function") {
    try {
      let ran = false;
      const task = spawnWithQaOwner(
        (cb, opts) => cAny.spawn(cb, opts),
        async (cAsync: Record<string, any>) => {
          ran = true;
          if (slot.closed) return;
          await fn(cAsync);
        },
        taskOpts
      );
      if (task !== null || ran) return task;
    } catch {
      // Fall through to microtask fallback below so manual timer mocks in tests do not deadlock.
    }
  }
  let canceled = false;
  const fallbackCx: Record<string, any> = {
    stop_propagation: () => {},
    notify: () => notifyQaSlot(slot),
    spawn: (nested: (cAsync: Record<string, any>) => Promise<void> | void) => spawnQaSlot(slot, nested),
    sleep: (ms = 0) => {
      const st = (globalThis as { setTimeout?: (cb: () => void, delay: number) => unknown }).setTimeout;
      return typeof st === "function"
        ? new Promise<void>((resolve) => {
            st(resolve, Math.max(0, Number(ms) || 0));
          })
        : Promise.resolve();
    },
  };
  Promise.resolve()
    .then(() => (canceled || slot.closed ? undefined : fn(fallbackCx)))
    .catch(() => {});
  return {
    cancel: () => {
      canceled = true;
    },
  };
}

function startQaSessionLoad(slot: QaScopeSlot): void {
  if (slot.loading || slot.missing || slot.closed || slot.session) return;
  if (typeof checking === "function" && checking()) return;
  slot.loading = true;
  import("./keep_ui_bridge.ts")
    .then((mod) => {
      slot.loading = false;
      if (slot.closed || slot.session) return;
      const transport =
        slot.opts.qaTransport ||
        new mod.KeepClientQaTransport({
          session: slot.opts.bridgeSession || "default",
          clientName: slot.opts.modName || "herdr-keep",
          autoReconnect: slot.opts.autoReconnect ?? true,
        });
      const modName =
        slot.opts.modName ||
        (slot.view && typeof slot.view === "object" ? String(slot.view._modName || "") : "") ||
        "keep-mod";
      const instanceId = slot.opts.instanceId || modName;
      slot.session = new mod.UiBridgeSession({
        instanceId,
        modName,
        slot: slot.opts.slot ?? null,
        overlay: slot.opts.overlay ?? null,
        modal: Boolean(slot.opts.modal),
        visible: slot.opts.visible !== false,
        transport,
        notify: () => notifyQaSlot(slot),
        spawn: (fn) => spawnQaSlot(slot, fn),
      });
      notifyQaSlot(slot);
    })
    .catch(() => {
      slot.loading = false;
      slot.missing = true;
    });
}

export function getQaFrameCollector(): QaFrameCollector | null {
  return _qaFrame;
}

function resolveKeyEvent(key: string, m: UiActionMeta): KeyEvent {
  return (m.ev && typeof (m.ev as any).key === "string" ? m.ev : { ...(m.ev || {}), key }) as KeyEvent;
}

function mountPrimitive<
  P extends Record<string, any>,
  S extends Record<string, any>,
  A extends Record<string, (...args: any[]) => any>,
>(
  id: string | null | undefined,
  factory: (nodeId: string, p: P) => UiPrimitiveInstance<S, A>,
  opts: P
): UiPrimitiveInstance<S, A> {
  const prim = factory(id || "", opts);
  const ring = _ring;
  if (_qaFrame && id) {
    const node = prim.toQaNode();
    if (ring?.focusedId === id) node.focused = true;
    _qaFrame.register(node);
  }
  if (ring) {
    // The outline marks keyboard focus only: a pointer action (it carries the host event) clears it.
    const invoke = prim.invoke;
    prim.invoke = (action, payload, meta) => {
      if (meta?.ev && action !== "hover" && action !== "key") ring.focusedId = null;
      return invoke(action, payload, meta);
    };
  }
  return prim;
}

/** Adds a control to the frame's Tab order. True when the keyboard is on it. */
function focusStop(id: string | null | undefined, activate: FocusStop["activate"], input: InputState | null = null) {
  if (!_ring || _ring.muted > 0) return false;
  const key = id || (input ? `input:${_ring.pending.size}` : "");
  if (!key) return false;
  _ring.pending.set(key, { id: key, activate, input, order: _ring.order });
  return !input && _ring.focusedId === key;
}

/**
 * Registers an enabled control as a Tab stop and draws its 2px focus outline over it, so nothing
 * moves. `color` must stand out from the control's own fill; `outside` draws around the control.
 */
function withFocusStop(
  el: Element,
  id: string | null | undefined,
  activate: (cx: Context) => void,
  { color = null, outside = false, round = false }: { color?: Color | null; outside?: boolean; round?: boolean } = {}
): Element {
  if (!focusStop(id, activate)) return el;
  let ringEl = div()
    .absolute()
    .border_2()
    .border_color(color || C().focusBorder);
  ringEl = outside ? ringEl.top(-3).left(-3).right(-3).bottom(-3) : ringEl.inset_0();
  return el.aria_active_descendant().child(round ? ringEl.rounded_full() : ringEl);
}

function commitFocusRing(): FocusRing | null {
  const ring = _ring;
  if (!ring) return null;
  ring.stops = [...ring.pending.values()].sort((a, b) => a.order - b.order);
  if (ring.focusedId !== null && !ring.pending.has(ring.focusedId)) ring.focusedId = null;
  return ring;
}

function moveRingFocus(ring: FocusRing, dir: 1 | -1, handle: FocusHandle | null, cx: Context): void {
  const { stops } = ring;
  const n = stops.length;
  if (n === 0) {
    handle?.focus?.();
    return;
  }
  let from = stops.findIndex((s) => s.input && isInputFocused(s.input));
  if (from < 0) from = stops.findIndex((s) => s.id === ring.focusedId);
  // A control that disappeared hands its place to the one that moved into it.
  const to = from >= 0 ? (from + dir + n) % n : dir > 0 ? Math.min(ring.at, n - 1) : (ring.at - 1 + n) % n;
  const prev = stops[from]?.input;
  const next = stops[to];
  ring.at = to;
  ring.focusedId = next.id;
  // The host reports blur and focus a moment later; the next render must already see the move.
  if (prev && prev !== next.input && _inputFocusState.has(prev)) setInputFocusTracked(prev, false);
  if (next.input) {
    next.input.focus();
    if (_inputFocusState.has(next.input)) setInputFocusTracked(next.input, true);
  } else if (handle) handle.focus();
  else prev?.blur?.();
  cx?.notify?.();
}

const RING_LEAVE_KEYS = /^(arrow)?(up|down|left|right)$|^(home|end|pageup|pagedown)$/;

/** Handles Tab, and Enter or Space on a focused control. False leaves the key to the mod. */
function handleRingKey(
  ring: FocusRing,
  ev: KeyEvent,
  cx: Context,
  handle: FocusHandle | null,
  claimTab: boolean
): boolean {
  const nk = normalizeKey(ev);
  if (nk.key === "tab" && !nk.hasModifier) {
    if (claimTab) return false;
    cx?.stop_propagation?.();
    moveRingFocus(ring, nk.shift ? -1 : 1, handle, cx);
    return true;
  }
  if (ring.focusedId === null || nk.hasModifier) return false;
  const cur = ring.stops.find((s) => s.id === ring.focusedId);
  if (!cur?.activate) return false;
  if (ring.stops.some((s) => s.input && isInputFocused(s.input))) {
    ring.focusedId = null;
    return false;
  }
  if (nk.key === "enter" || nk.key === "space" || nk.key === " ") {
    cx?.stop_propagation?.();
    if (!ev?.is_held) {
      cur.activate(cx);
      cx?.notify?.();
    }
    return true;
  }
  // The mod's own list cursor takes over, so Enter must mean its row again.
  if (RING_LEAVE_KEYS.test(nk.key)) {
    ring.focusedId = null;
    cx?.notify?.();
  }
  return false;
}

type FrameKeyHandler = ((ev: KeyEvent, cx: Context) => void) | null;

function frameKeyHandler(
  ring: FocusRing | null,
  handle: FocusHandle | null,
  claimTab: boolean,
  onKeyDown: FrameKeyHandler
): FrameKeyHandler {
  if (!ring) return onKeyDown;
  return (ev, cx) => {
    if (!handleRingKey(ring, ev, cx, handle, claimTab)) onKeyDown?.(ev, cx);
  };
}

/**
 * The host binds Tab at the window root, which would move the keyboard out of the frame before
 * `on_key_down` sees it. These bindings sit deeper, so they win.
 */
function bindFrameFocusKeys(cx: KeepCx | Record<string, any> | null | undefined): void {
  const context = "KeepPopup || KeepFocus";
  try {
    (cx as Record<string, any> | null | undefined)?.bind_keys?.([
      { keystroke: "tab", action: "keep_focus_next", context },
      { keystroke: "shift-tab", action: "keep_focus_prev", context },
    ]);
  } catch {}
}

function withFrameFocusKeys(el: Element, onKey: FrameKeyHandler, hasPopupContext: boolean): Element {
  if (!onKey) return el;
  const press = (shift: boolean) => (_ev: unknown, cx: Context) => {
    cx.stop_propagation();
    onKey({ key: "tab", keystroke: shift ? "shift-tab" : "tab", modifiers: { shift } } as unknown as KeyEvent, cx);
  };
  const out = hasPopupContext ? el : el.key_context("KeepFocus");
  return out.on_action("keep_focus_next", press(false)).on_action("keep_focus_prev", press(true));
}

const createScrollRegionPrimitive = definePrimitive({
  name: "scroll-region",
  role: "scroll",
  state: (p: { label?: string | null; meta?: Record<string, unknown> }) => ({
    label: p.label ?? null,
    enabled: true,
  }),
  api: () => ({}),
  actions: () => ["scroll_to"],
  dispatch: (action, payload, { props, meta }) => {
    if (action === "scroll_to") {
      (props as { onScrollTo: (offset: number, cx: any) => void }).onScrollTo(
        Number(payload?.value ?? 0) || 0,
        meta.cx
      );
      return { handled: true };
    }
    return { handled: false };
  },
  describe: (p) => ({
    label: p.label ?? null,
    ...(p.meta ? { meta: p.meta } : {}),
  }),
});

export function setQaScopeMeta(scope: ViewScope | null | undefined, patch: Partial<QaBridgePeerMeta>): void {
  if (!scope) return;
  const slot = _qaSlots.get(scope);
  if (!slot) return;
  if (patch.visible !== undefined) slot.opts.visible = patch.visible;
  if (patch.modal !== undefined) slot.opts.modal = patch.modal;
  if (patch.slot !== undefined) slot.opts.slot = patch.slot;
  if (patch.overlay !== undefined) slot.opts.overlay = patch.overlay;
  slot.session?.setMeta(patch);
}

/** Runs `fn` with its controls left out of the Tab order. */
function withoutFocusStops<T>(skip: boolean, fn: () => T): T {
  const ring = _ring;
  if (!ring || !skip) return fn();
  ring.muted++;
  try {
    return fn();
  } finally {
    ring.muted--;
  }
}

/**
 * Tab follows the order in which controls are built. Where a render builds a part before the one
 * above it, wrap that part: lower `order` comes first, the default is 0.
 */
export function zedFocusOrder<T>(order: number, fn: () => T): T {
  const ring = _ring;
  if (!ring) return fn();
  const prev = ring.order;
  ring.order = order;
  try {
    return fn();
  } finally {
    ring.order = prev;
  }
}

export function zedInertRegion<T>(inert: boolean, fn: () => T): T {
  if (!_qaFrame) return withoutFocusStops(inert, fn);
  _qaFrame.pushInert(inert);
  try {
    return withoutFocusStops(inert, fn);
  } finally {
    _qaFrame.popInert();
  }
}

export function zedParentScope<T>(parentId: string | null | undefined, fn: () => T): T {
  if (!_qaFrame || !parentId || typeof _qaFrame.pushParent !== "function") return fn();
  _qaFrame.pushParent(parentId);
  try {
    return fn();
  } finally {
    _qaFrame.popParent?.();
  }
}

export function zedHoverGroup<T>(parentId: string | null | undefined, fn: () => T): T {
  if (!_qaFrame || !parentId) return fn();
  const hasParent = typeof _qaFrame.pushParent === "function";
  if (hasParent) _qaFrame.pushParent!(parentId);
  _qaFrame.pushHoverParent(parentId);
  try {
    return fn();
  } finally {
    _qaFrame.popHoverParent();
    if (hasParent) _qaFrame.popParent?.();
  }
}

export function zedDisclosureBody<T>(expanded: boolean, fn: () => T, parentId?: string | null): T {
  if (!_qaFrame) return withoutFocusStops(!expanded, fn);
  const hasParent = Boolean(parentId && typeof _qaFrame.pushParent === "function");
  if (hasParent) _qaFrame.pushParent!(parentId!);
  _qaFrame.pushCollapsed(!expanded);
  try {
    return withoutFocusStops(!expanded, fn);
  } finally {
    _qaFrame.popCollapsed();
    if (hasParent) _qaFrame.popParent?.();
  }
}

interface ScrollRegionOpts {
  qaId?: string | null;
  onScrollTo?: (offset: number, cx: any) => void;
  onScrollWheel?: ((ev: any, cx: any) => void) | null;
  trackScroll?: boolean;
  label?: string | null;
  meta?: Record<string, unknown>;
}

/**
 * Names a scroll area for the UI bridge. With `bar` it also scrolls `el` vertically and, while the
 * content is taller than the area, shows a thumb and a solid bottom line until the end is reached.
 * "fill" takes the space left in the parent column, "fit" the height of `el`. `el` is then the empty
 * container without an overflow of its own. Its content goes into `children`, because a flex column
 * would shrink children added directly instead of scrolling them, and its space above and below into
 * `padY`, because the host would let content that fits scroll by the area's own padding.
 */
export function zedScrollRegion(
  el: Element,
  id: string,
  scrollHandle: any,
  opts?: ScrollRegionOpts &
    (
      | { bar?: undefined; children?: undefined; padY?: undefined }
      | { bar: "fill" | "fit"; children: Element[]; padY?: number | [number, number] }
    )
): Element {
  let out = el.id(id);
  if (opts?.trackScroll && scrollHandle && typeof (out as any).track_scroll === "function") {
    out = (out as any).track_scroll(scrollHandle);
  }
  const onScrollTo =
    opts?.onScrollTo ||
    ((offset: number, c2: any) => {
      scrollHandle?.scroll_to_item?.(offset);
      c2?.notify?.();
    });
  mountPrimitive(opts?.qaId ?? id, createScrollRegionPrimitive, {
    label: opts?.label ?? null,
    meta: opts?.meta,
    onScrollTo,
  } as any);
  const onWheel = opts?.onScrollWheel;
  if (!opts?.bar) {
    return onWheel && typeof (out as any).on_scroll_wheel === "function" ? (out as any).on_scroll_wheel(onWheel) : out;
  }

  const [padTop, padBottom] = typeof opts.padY === "number" ? [opts.padY, opts.padY] : (opts.padY ?? [0, 0]);
  const cue: ScrollCue = { handle: scrollHandle, ...readScrollCue(scrollHandle) };
  _frameCues?.push(cue);
  const scope = _frameScope;
  if (opts.bar === "fill") out = out.flex_1().min_h(0).w_full();
  out = out
    .overflow_y_scroll()
    .children(
      opts.children.map((child, i) => {
        // The space belongs to the end children, so that `scroll_to_item` still counts the same ones.
        const top = i === 0 ? padTop : 0;
        const bottom = i === opts.children.length - 1 ? padBottom : 0;
        if (!top && !bottom) return child.flex_shrink_0();
        return v_flex().w_full().flex_none().pt(top).pb(bottom).child(child.flex_shrink_0());
      })
    )
    .on_scroll_wheel((ev, c2) => {
      onWheel?.(ev, c2);
      if (scope) watchScrollCues(scope, [cue]);
    });
  const view = v_flex()
    .id(`${id}-view`)
    .relative()
    .w_full()
    .on_size_change((_sz, c2) => {
      if (scrollCueChanged(cue)) c2.notify();
    })
    .child(out)
    .when(cue.overflows, (x) => x.child(zedScrollThumb(id)))
    .when(cue.more, (x) =>
      x.child(div().absolute().bottom(0).left(0).right(0).border_b(1).border_color(C().borderStrong))
    );
  return opts.bar === "fill" ? view.flex_1().min_h(0) : view.flex_none();
}

/**
 * The thumb of the scroll area named `id`, which lies in the same `relative` box. The host draws it
 * 6px wide and 4px off the edge; this box moves it 3px outward and cuts it to 4px, so 7px of the
 * 12px inset stay clear beside the content.
 */
export function zedScrollThumb(id: string, axis: "vertical" | "horizontal" = "vertical"): Element {
  const vertical = axis === "vertical";
  // Drawn from its own box: from the area's bounds the thumb would not move with `track`.
  const bar = (vertical ? Scrollbar.vertical(id) : Scrollbar.horizontal(id)).mode("always").viewport_from_layout();
  const track = div().absolute().child(bar.size_full());
  const box = div()
    .absolute()
    .right(0)
    .bottom(0)
    .overflow_hidden()
    .opacity(0.6)
    .child(vertical ? track.top(0).bottom(0).right(-3).w(8) : track.left(0).right(0).bottom(-3).h(8));
  return vertical ? box.top(0).w(5) : box.left(0).h(5);
}

/** What a scroll area showed when it was drawn. */
interface ScrollCue {
  handle: ScrollHandle | null;
  overflows: boolean;
  more: boolean;
}

function readScrollCue(handle: ScrollHandle | null): { overflows: boolean; more: boolean } {
  if (!handle) return { overflows: false, more: false };
  const seen = handle.viewport_size().height;
  const rest = handle.content_size().height - 1;
  const overflows = seen < rest;
  return { overflows, more: overflows && handle.offset().y + seen < rest };
}

function scrollCueChanged(cue: ScrollCue): boolean {
  const now = readScrollCue(cue.handle);
  return now.overflows !== cue.overflows || now.more !== cue.more;
}

let _frameScope: ViewScope | null = null;
let _frameCues: ScrollCue[] | null = null;
const _cueWatch = new WeakMap<ViewScope, () => void>();

/** A handle knows its sizes only after layout: draw again if they turn out different. The second
 *  look comes after a row or section has finished opening. */
function watchScrollCues(scope: ViewScope, cues: ScrollCue[]): void {
  _cueWatch.get(scope)?.();
  const look = (delay: number, later: number | null): void => {
    _cueWatch.set(
      scope,
      scope.after(delay, () => {
        if (cues.some(scrollCueChanged)) scope.notify();
        else if (later !== null) look(later, null);
      })
    );
  };
  look(50, 200);
}

export function getActiveFrameSnapshot(): FrameSnapshot | null {
  return _frameSnap;
}

/**
 * Pins Host FFI reads (`shared`, `settings`, `theme`, `window`, etc.) for the duration
 * of a single synchronous UI render pass. Re-entrant: nested calls share the outer snapshot.
 */
export function withFrameSnapshot<T>(fn: () => T, scope?: ViewScope | null): T {
  if (!scope && _frameSnap !== null) return fn();
  // Scoped root renders always begin a fresh frame so a prior QuickJS watchdog
  // `interrupted` abort (which skips JS `finally`) cannot poison `_frameSnap`, `_qaFrame`, the
  // pinned locale or the focus ring.
  _qaFrame = null;
  _frameSnap = null;
  _pinnedLocale = null;
  _ring = scope ? (_focusRings.get(scope) ?? null) : null;
  _frameScope = scope ?? null;
  const cues: ScrollCue[] = [];
  _frameCues = cues;
  if (_ring) {
    const ring = _ring;
    ring.pending = new Map();
    ring.muted = 0;
    ring.order = 0;
    // The user pressed into an input: the keyboard left the outlined control.
    if (
      ring.focusedId !== null &&
      ring.stops.some((s) => s.input && s.id !== ring.focusedId && isInputFocused(s.input))
    ) {
      ring.focusedId = null;
    }
  }
  const nextSnap: FrameSnapshot = {
    shared: new Map<string, unknown>(),
    hasHostSettings: false,
    hostSettings: null,
    hasTheme: false,
    theme: null,
    palette: null,
    locale: null,
    raw: {},
    core: {},
  };
  let activeSession: QaBridgeSessionLike | null = null;
  let t0 = 0;
  try {
    _frameSnap = nextSnap;
    const slot = scope ? (_qaSlots.get(scope) ?? null) : null;
    if (slot && !slot.closed && !(typeof checking === "function" && checking())) {
      if (!slot.session && !slot.loading && !slot.missing) {
        if (slot.opts.qaTransport || frameShared("keep.ui_bridge.enabled") === true) {
          startQaSessionLoad(slot);
        }
      }
      activeSession = slot.session;
      if (activeSession) {
        t0 = qaNowMs();
        activeSession.beginFrame();
        _qaFrame = activeSession.collector;
      }
    }
    const out = fn();
    if (scope && cues.length > 0 && !(typeof checking === "function" && checking())) watchScrollCues(scope, cues);
    return out;
  } finally {
    _qaFrame = null;
    _frameSnap = null;
    _ring = null;
    _frameScope = null;
    _frameCues = null;
    if (activeSession) {
      try {
        const elapsedMs = Math.max(0, qaNowMs() - t0);
        activeSession.endFrame(elapsedMs);
      } catch {
        // Ensure frame cleanup completes even if QA instrumentation throws.
      }
    }
  }
}

export function frameShared(key: string): unknown {
  if (!_frameSnap) return shared(key);
  if (_frameSnap.shared.has(key)) return _frameSnap.shared.get(key);
  const val = shared(key);
  _frameSnap.shared.set(key, val);
  return val;
}

export function invalidateFrameShared(key: string, nextValue?: unknown, hasValue = false): void {
  if (!_frameSnap) return;
  if (hasValue) _frameSnap.shared.set(key, nextValue);
  else _frameSnap.shared.delete(key);
  _frameSnap.locale = null;
  _frameSnap.palette = null;
  _frameSnap.core = {};
}

export function frameHostSettings(): Record<string, any> | null {
  if (typeof hostSettings !== "function") return null;
  if (!_frameSnap) return (hostSettings() as Record<string, any> | null) || null;
  if (!_frameSnap.hasHostSettings) {
    _frameSnap.hasHostSettings = true;
    _frameSnap.hostSettings = (hostSettings() as Record<string, any> | null) || null;
  }
  return _frameSnap.hostSettings;
}

/**
 * The host zoom (`Settings › zoom`). herdr-app multiplies every length a mod authors by it, while
 * mouse positions, event bounds, and `on_size_change` sizes arrive in window pixels (already
 * zoomed) and `ScrollHandle.offset()` in script pixels (divided back). Divide window pixels by
 * this before mixing them with authored lengths or scroll offsets.
 */
export function hostZoom(): number {
  const z = Number(frameHostSettings()?.zoom);
  return z > 0 ? z : 1;
}

/**
 * Records the laid-out height of `el` in `store[key]`, in script pixels, and re-renders when it changes.
 *
 * herdr-app scales each authored length by the zoom and GPUI rounds each one to whole device pixels
 * on its own, so a box sized to a sum of row heights (`rows × rowH`) lands a pixel off the rows stacked
 * inside it at a fractional zoom: the last row is clipped, or a strip shows below it. A height read back
 * from layout rounds to exactly the edge it was measured from, so a box sized with
 * `measuredHeight(store, key, estimate)` closes around the measured content at any zoom. `el` must
 * size to its content (`flex_none`), not to the box being sized.
 */
export function measureHeight(
  el: Element,
  store: Record<string, number>,
  key: string,
  isClosed: () => boolean = () => false
): Element {
  return el.on_size_change((sz, cx) => {
    if (isClosed() || !sz) return;
    const h = sz.height / hostZoom();
    if (!(h >= 0) || Math.abs(h - (store[key] ?? -1)) < 0.001) return;
    store[key] = h;
    cx?.notify?.();
  });
}

/** The height `measureHeight` recorded for `key`, or `estimate` before the first layout. */
export function measuredHeight(store: Record<string, number>, key: string, estimate: number): number {
  const h = store[key];
  return typeof h === "number" && h >= 0 ? h : estimate;
}

export function frameTheme(): Record<string, any> | null {
  if (typeof theme !== "function") return null;
  if (!_frameSnap) return (theme() as Record<string, any> | null) || null;
  if (!_frameSnap.hasTheme) {
    _frameSnap.hasTheme = true;
    _frameSnap.theme = (theme() as Record<string, any> | null) || null;
  }
  return _frameSnap.theme;
}

export function I(name: string): string {
  const s = String(name || "");
  if (s.includes("/")) return s;
  return /\.[a-z0-9]+$/i.test(s) ? `mods/keep-sidebar/icons/${s}` : `mods/keep-sidebar/icons/${s}.svg`;
}

export function hostUiFontSize(): number {
  const v = Number(frameHostSettings()?.ui_font_size);
  return Number.isFinite(v) && v >= 9 && v <= 24 ? v : 13;
}

export function hostCodeFont(): { family: string | null; size: number } {
  const hs = frameHostSettings();
  const v = Number(hs?.font_size);
  return {
    family: (hs?.font_family as string | null) || null,
    size: Number.isFinite(v) && v >= 9 && v <= 28 ? v : 14,
  };
}

/** How the terminal beside a mod sets its text, for a view that stands in for one. */
export function hostTerminalLook(): {
  family: string | null;
  size: number;
  weight: number;
  lineH: number;
  cellScale: number;
  padX: number;
  padY: number;
} {
  const hs = frameHostSettings();
  const num = (v: unknown, fallback: number): number => (Number.isFinite(Number(v ?? NaN)) ? Number(v) : fallback);
  const { family, size } = hostCodeFont();
  const pad = Array.isArray(hs?.terminal_padding) ? hs.terminal_padding : [];
  return {
    family,
    size,
    weight: num(hs?.font_weight, 500),
    lineH: Math.round(size * 1.32 * num(hs?.terminal_line_height, 1)),
    cellScale: num(hs?.terminal_cell_width, 1),
    padX: num(pad[0], UI.inset),
    padY: num(pad[1], UI.inset),
  };
}

/** Line pitch of monospace text at `size`, the same in every code view: 18px at 12-13px. */
export function codeLineH(size: number): number {
  return Math.max(18, Math.round(size * 1.35));
}

export const UI = {
  // Role-based productive type ramp anchored to rounded host ui_font_size (default 13px):
  // Display 17 / Title 15 / Body & Control 13 / Sub 12 / Meta 11 / Micro 10.
  get fsDisplay() {
    return Math.round(hostUiFontSize()) + 4;
  },
  get fsTitle() {
    return Math.round(hostUiFontSize()) + 2;
  },
  get fsBody() {
    return Math.round(hostUiFontSize());
  },
  get fsControl() {
    return Math.round(hostUiFontSize());
  },
  get fsSub() {
    const b = Math.round(hostUiFontSize());
    return Math.min(b, Math.max(10, b - 1));
  },
  get fsMeta() {
    const b = Math.round(hostUiFontSize());
    return Math.min(b, Math.max(9, b - 2));
  },
  get fsMicro() {
    const b = Math.round(hostUiFontSize());
    return Math.min(b, Math.max(9, b - 3));
  },
  // One size ladder for the whole UI, so the window chrome and everything that opens over it scale
  // together: chrome bars (46) > overlay bars (32) > controls and list rows (28) > small (24).
  /** Window chrome bars: the header and the sidebar's top and search rows. */
  barH: 46,
  /** The bottom row: the status bar and the sidebar footer, which share one line. */
  statusH: 32,
  /** Left and right inset of the sidebar, panels, menus and dialogs. */
  inset: 12,
  /** Overlay bars: dialog head, bands, notice, toast, undo strip, banner, dormant bar. Their controls
   *  are flush: they fill the bar's height and touch each other and its edges. */
  dlgHeadH: 32,
  /** Bars of a dialog: its head, tabs, search row and foot, and each row of a launch bar. */
  modalBarH: 32,
  /** One row of a list in a dialog. */
  modalRowH: 28,
  /** Shortest list dialog, so that a short list does not leave a flat strip. */
  dialogMinH: 400,
  /** Tallest dialog. Every dialog but a confirmation keeps the top edge this height gives. */
  dialogH: 640,
  /** Width of a list dialog: New thread, Add project, Pull requests and Archive. */
  dialogW: 680,
  /** Foot of a popup. */
  dlgFootH: 32,
  sectionHeadH: 28,
  /** Space above every group head after the first, so that it reads with its own rows. */
  groupGap: 12,
  /** Controls inside rows: segments, steppers, inline inputs. */
  ctlH: 28,
  /** A standalone input bar (search fields over lists). */
  inputH: 32,
  /** Menu items and single-line list rows (archive, PRs, pickers, folders). */
  listRowH: 28,
  btnH: 28,
  btnSmH: 24,
  iconBtn: 28,
  icon: 14,
  iconSm: 13,
  /** Glyphs beside 11px meta text. */
  iconXs: 11,
  /** Line height of pills and meta text, so a Hangul fallback font does not move the digits. */
  metaLine: "16px" as const,
  switchW: 32,
  switchH: 18,
  /** Space above and below a menu's row list. Heads, input bars and feet stay flush. */
  menuPadY: 4,
  /** Space after the last row of a list in a dialog, which may end at the dialog's edge. */
  listEndPad: 8,
  popupMenuW: 240,
  popupSnoozeW: 240,
  popupFilterW: 240,
};

export function getHerdrHostLanguage(): Locale | null {
  const hs = frameHostSettings();
  const fromHost = normalizeLocale(hs?.language || hs?.locale || hs?.ui_language);
  if (fromHost) return fromHost;
  return normalizeLocale(frameShared("keep.herdrLanguage"));
}

export function getLanguageSetting(): Locale | "system" {
  const lang = (frameShared("keep.settings") as Record<string, any> | null)?.language;
  return lang === "en" || lang === "ko" ? lang : "system";
}

let _pinnedLocale: Locale | null = null;

export function withActiveLocale<T>(locale: Locale, fn: () => T): T {
  const prev = _pinnedLocale;
  _pinnedLocale = locale;
  try {
    return fn();
  } finally {
    _pinnedLocale = prev;
  }
}

export function getActiveLocale(): Locale {
  if (_pinnedLocale) return _pinnedLocale;
  if (_frameSnap?.locale) return _frameSnap.locale;
  const pref = getLanguageSetting();
  const resolved =
    pref === "en" || pref === "ko"
      ? pref
      : getHerdrHostLanguage() || normalizeLocale(frameShared("keep.systemLocale")) || "en";
  if (_frameSnap) _frameSnap.locale = resolved;
  return resolved;
}

export function t(key: string, vars: Record<string, unknown> | null = null): string {
  return translate(getActiveLocale(), key, vars);
}

// ---------------------------------------------------------------------------
// Timer Context Binding & Managed View Scope
// ---------------------------------------------------------------------------

interface ModTimerEntry {
  owner: string | null;
  disposed: boolean;
  provider: TimerProvider | null;
}

let _syncTimerProvider: TimerProvider | null = null;
const _modTimerEntries: ModTimerEntry[] = [];
const _timerDisposeHooks = new Set<() => void | Promise<void>>();
const _timerMountHooks = new Set<() => void>();

registerLiveTimerResolver(() => {
  const live: TimerProvider[] = [];
  if (
    _syncTimerProvider &&
    (typeof _syncTimerProvider.after === "function" || typeof _syncTimerProvider.sleep === "function")
  ) {
    live.push(_syncTimerProvider);
  }
  for (let i = _modTimerEntries.length - 1; i >= 0; i--) {
    const e = _modTimerEntries[i];
    if (e && !e.disposed && e.provider) {
      live.push(e.provider);
    }
  }
  return live;
});

export function registerTimerDisposeHook(fn: () => void | Promise<void>): () => void {
  if (typeof fn === "function") {
    _timerDisposeHooks.add(fn);
  }
  return () => {
    _timerDisposeHooks.delete(fn);
  };
}

export function registerTimerMountHook(fn: () => void): () => void {
  if (typeof fn === "function") {
    _timerMountHooks.add(fn);
  }
  return () => {
    _timerMountHooks.delete(fn);
  };
}

export function makeTimerProviderFromCx(cx: KeepCx | Record<string, any> | null | undefined): TimerProvider | null {
  if (!cx) return null;
  const cxAny = cx as Record<string, any>;
  const hasSleep = typeof cxAny.sleep === "function";
  const hasAfter = typeof cxAny.timer?.after === "function";
  if (!hasSleep && !hasAfter) return null;
  return {
    sleep: hasSleep ? (ms: number) => cxAny.sleep(ms) : null,
    after: hasAfter ? (ms: number, cb: () => void) => cxAny.timer.after(ms, cb) : null,
  };
}

export function syncDefaultTimerProvider(): TimerProvider | null {
  if (typeof _syncTimerProvider?.after === "function") {
    setDefaultTimerProvider(_syncTimerProvider);
    return _syncTimerProvider;
  }
  for (let i = _modTimerEntries.length - 1; i >= 0; i--) {
    const entry = _modTimerEntries[i];
    if (!entry?.disposed && typeof entry.provider?.after === "function") {
      setDefaultTimerProvider(entry.provider);
      return entry.provider;
    }
  }
  if (typeof _syncTimerProvider?.sleep === "function") {
    setDefaultTimerProvider(_syncTimerProvider);
    return _syncTimerProvider;
  }
  for (let i = _modTimerEntries.length - 1; i >= 0; i--) {
    const entry = _modTimerEntries[i];
    if (!entry?.disposed && typeof entry.provider?.sleep === "function") {
      setDefaultTimerProvider(entry.provider);
      return entry.provider;
    }
  }
  for (let i = _modTimerEntries.length - 1; i >= 0; i--) {
    const entry = _modTimerEntries[i];
    if (!entry?.disposed && entry.provider) {
      setDefaultTimerProvider(entry.provider);
      return entry.provider;
    }
  }
  setDefaultTimerProvider(_syncTimerProvider);
  return _syncTimerProvider;
}

export function setSyncTimerProviderFromCx(cx: KeepCx | Record<string, any> | null | undefined): TimerProvider | null {
  const next = makeTimerProviderFromCx(cx);
  if (next) {
    _syncTimerProvider = {
      sleep: next.sleep || _syncTimerProvider?.sleep || null,
      after: next.after || _syncTimerProvider?.after || null,
    };
  } else {
    _syncTimerProvider = null;
  }
  return syncDefaultTimerProvider();
}

export function clearSyncTimerProvider(): void {
  _syncTimerProvider = null;
  syncDefaultTimerProvider();
}

export function hasActiveModTimerEntries(): boolean {
  return _modTimerEntries.some((e) => !e?.disposed);
}

/**
 * Binds a GPUI mod view context so KeepClient timers work without global setTimeout.
 * `owner` names a view that has one copy at a time: an entry it left behind is dropped. The host
 * never closes a view whose `init` it interrupted, and that entry would skip the mount hooks.
 */
export function bindModTimerContext(
  cx: KeepCx | Record<string, any> | null | undefined,
  owner: string | null = null
): () => void | Promise<void> {
  if ((typeof checking === "function" && checking()) || !cx) {
    return () => {};
  }
  if (owner) {
    for (let i = _modTimerEntries.length - 1; i >= 0; i--) {
      if (_modTimerEntries[i].owner !== owner) continue;
      _modTimerEntries[i].disposed = true;
      _modTimerEntries.splice(i, 1);
    }
  }
  const entry: ModTimerEntry = {
    owner,
    disposed: false,
    provider: null,
  };
  const baseProv = makeTimerProviderFromCx(cx);
  if (baseProv) {
    const sleepFn = baseProv.sleep;
    const afterFn = baseProv.after;
    entry.provider = {
      sleep: sleepFn
        ? (ms: number) => (entry.disposed ? Promise.reject(new Error("View timer disposed")) : sleepFn(ms))
        : null,
      after: afterFn ? (ms: number, cb: () => void) => (entry.disposed ? null : afterFn(ms, cb)) : null,
      isDisposed: () => entry.disposed,
    };
  }
  const wasEmpty = !hasActiveModTimerEntries();
  _modTimerEntries.push(entry);
  syncDefaultTimerProvider();
  if (wasEmpty) {
    for (const hook of _timerMountHooks) {
      try {
        hook();
      } catch {}
    }
  }

  const cxAny = cx as Record<string, any>;
  let bindTask: { cancel?: () => void } | null = null;
  if (typeof cxAny.spawn === "function" && !entry.provider?.sleep) {
    try {
      bindTask = cxAny.spawn(async (cAsync: any) => {
        if (entry.disposed) return;
        const asyncProv = makeTimerProviderFromCx(cAsync);
        if (asyncProv) {
          const asyncSleep = asyncProv.sleep;
          entry.provider = {
            sleep: asyncSleep
              ? (ms: number) => {
                  if (entry.disposed) return Promise.reject(new Error("View timer disposed"));
                  return asyncSleep(ms);
                }
              : null,
            after: asyncProv.after || entry.provider?.after || null,
            isDisposed: () => entry.disposed,
          };
          syncDefaultTimerProvider();
        }
      }) as { cancel?: () => void } | null;
    } catch {}
  }

  return () => {
    entry.disposed = true;
    try {
      bindTask?.cancel?.();
    } catch {}
    bindTask = null;
    const idx = _modTimerEntries.indexOf(entry);
    if (idx >= 0) _modTimerEntries.splice(idx, 1);
    syncDefaultTimerProvider();
    const waits: Promise<void>[] = [];
    for (const hook of _timerDisposeHooks) {
      try {
        const wait = hook();
        if (wait) waits.push(wait);
      } catch {}
    }
    if (waits.length > 0) return Promise.all(waits).then(() => {});
  };
}

/** Open dialogs and popups by mod name, so thread navigation keys leave the threads behind them alone. */
export const OPEN_DIALOGS_KEY = "keep.openDialogs";

function trackOpenDialog(scope: ViewScope, modName: string, overlay: string): void {
  setShared(OPEN_DIALOGS_KEY, { ...(shared(OPEN_DIALOGS_KEY) as Record<string, string> | null), [modName]: overlay });
  scope.track(() => {
    const open = { ...(shared(OPEN_DIALOGS_KEY) as Record<string, string> | null) };
    if (open[modName] !== overlay) return;
    delete open[modName];
    setShared(OPEN_DIALOGS_KEY, open);
  });
}

/**
 * Hidden child view that owns a wait with no cancel handle. The host cancels a released child's tasks quietly;
 * the same wait owned by the mod's own view is reported as stranded each time the mod closes.
 */
class OwnedTaskView extends View {
  init(props: Record<string, any> | undefined, cx: AsyncContext): void {
    cx.spawn(props?.run);
  }

  render(): Element {
    return div();
  }
}

/**
 * Manages timer binding, safe async spawn, closure-token delayed callbacks, and teardown for a view.
 */
export function createViewScope(
  view: Record<string, any> | null | undefined,
  cx: KeepCx | Record<string, any> | null | undefined,
  opts?: QaBridgeViewOpts | null
): ViewScope {
  if (view && typeof view === "object") {
    view._closed = false;
  }
  const cleanups = new Set<() => void>();
  const tasks = new Set<{ cancel?: () => void }>();
  // Toasts stack, so a second one is not a leftover.
  const single = Boolean(opts?.overlay) && opts?.modName !== "keep-toast";
  const unbindTimers = bindModTimerContext(cx, (single && opts?.modName) || null);
  let closed = false;
  let gen = 0;
  const cxAny = cx as Record<string, any> | null | undefined;
  const qaSlot: QaScopeSlot | null =
    opts || (typeof shared === "function" && shared("keep.ui_bridge.enabled") === true)
      ? {
          view,
          cx,
          opts: opts || {},
          session: null,
          loading: false,
          missing: false,
          closed: false,
        }
      : null;

  const scope: ViewScope = {
    get closed() {
      return closed || Boolean(view?._closed);
    },
    get cleanupCount() {
      return cleanups.size;
    },
    track<T extends () => void>(fn: T): T {
      if (typeof fn === "function") cleanups.add(fn);
      return fn;
    },
    spawn(fn, onError = null) {
      if (scope.closed || !cxAny || typeof cxAny.spawn !== "function") return null;
      let task: { cancel?: () => void } | null = null;
      task = cxAny.spawn(async (cAsync: any) => {
        try {
          if (scope.closed) return;
          await fn(cAsync, () => scope.closed);
        } catch (err) {
          if (!scope.closed && typeof onError === "function") {
            try {
              onError(err, cAsync);
            } catch {}
          }
        } finally {
          if (task) tasks.delete(task);
          if (!scope.closed) {
            try {
              cAsync?.notify?.();
            } catch {}
          }
        }
      }) as { cancel?: () => void } | null;
      if (task && typeof task.cancel === "function") {
        if (scope.closed) {
          try {
            task.cancel();
          } catch {}
        } else {
          tasks.add(task);
        }
      }
      return task;
    },
    after(delayMs, fn, cxOverride = null) {
      if (scope.closed) return () => {};
      const token = gen;
      let active = true;
      const provider = cxOverride ? makeTimerProviderFromCx(cxOverride) : null;
      let cancel = () => {};
      const cancelTimer = scheduleSafeTimer(
        delayMs,
        () => {
          cleanups.delete(cancel);
          if (!active || scope.closed || token !== gen) return;
          active = false;
          try {
            fn();
          } catch {}
        },
        provider
      );
      cancel = () => {
        active = false;
        cleanups.delete(cancel);
        try {
          cancelTimer?.();
        } catch {}
      };
      cleanups.add(cancel);
      return cancel;
    },
    onCommand(handler) {
      if (typeof checking === "function" && checking()) return;
      scope.spawn(async (taskCx) => {
        const run = async (): Promise<void> => {
          while (!scope.closed) {
            const cmd = await nextCommand().catch(() => null);
            if (!cmd || scope.closed) break;
            handler(cmd, taskCx);
          }
        };
        // gpui-kit.d.ts spells this method `new(...)`, which TypeScript reads as a construct signature.
        const host = taskCx as unknown as { new?: (view: typeof OwnedTaskView, props: object) => Entity };
        if (typeof host.new !== "function") return run();
        const owner = host.new(OwnedTaskView, { run });
        scope.track(() => {
          owner.release();
        });
      });
    },
    notify(targetCx = cx) {
      if (scope.closed) return;
      try {
        (targetCx as Record<string, any> | null | undefined)?.notify?.();
      } catch {}
    },
    close() {
      if (closed) return;
      closed = true;
      gen++;
      if (qaSlot) {
        qaSlot.closed = true;
        qaSlot.notifyPending = false;
        try {
          qaSlot.notifyTask?.cancel?.();
        } catch {}
        qaSlot.notifyTask = null;
        _qaSlots.delete(scope);
        try {
          qaSlot.session?.dispose();
        } catch {}
        qaSlot.session = null;
      }
      if (view && typeof view === "object") {
        view._closed = true;
      }
      const activeTasks = [...tasks];
      tasks.clear();
      for (const task of activeTasks) {
        try {
          task?.cancel?.();
        } catch {}
      }
      let closing: void | Promise<void> = undefined;
      try {
        closing = unbindTimers?.();
      } catch {}
      const pending = [...cleanups];
      cleanups.clear();
      for (const fn of pending) {
        try {
          fn?.();
        } catch {}
      }
      return closing;
    },
  };
  if (qaSlot) {
    _qaSlots.set(scope, qaSlot);
    if (
      !(typeof checking === "function" && checking()) &&
      (qaSlot.opts.qaTransport || (typeof shared === "function" && shared("keep.ui_bridge.enabled") === true))
    ) {
      startQaSessionLoad(qaSlot);
    }
  }
  if (opts?.overlay && opts.modName && opts.modName !== "keep-toast" && !checking()) {
    trackOpenDialog(scope, opts.modName, opts.overlay);
  }
  // An "overlay" key marks a dialog or popup view, whose frame owns Tab.
  if (opts && "overlay" in opts && opts.modName !== "keep-toast" && !(typeof checking === "function" && checking())) {
    _focusRings.set(scope, { stops: [], pending: new Map(), focusedId: null, at: 0, muted: 0, order: 0 });
    bindFrameFocusKeys(cx);
  }
  return scope;
}

/**
 * Latest-wins & paginated async state loader with optional delayed loading indicator and view property sync.
 */
export interface AsyncLoaderFields {
  loading?: string;
  loadingMore?: string;
  showLoading?: string;
  error?: string;
}

export interface AsyncLoaderOpts {
  view?: Record<string, any> | null;
  onUpdate?: ((loader: AsyncLoader, cx: KeepCx | null) => void) | null;
  fields?: AsyncLoaderFields | null;
}

export class AsyncLoader {
  _view: Record<string, any> | null;
  _onUpdate: ((loader: AsyncLoader, cx: KeepCx | null) => void) | null;
  _fields: AsyncLoaderFields | null;
  _gen: number;
  _cancelDelay: (() => void) | null;
  loading: boolean;
  loadingMore: boolean;
  showLoading: boolean;
  error: string | null;

  constructor(opts: AsyncLoaderOpts = {}) {
    this._view = opts.view || null;
    this._onUpdate = typeof opts.onUpdate === "function" ? opts.onUpdate : null;
    this._fields =
      opts.fields ||
      (this._view
        ? {
            loading: "loading",
            loadingMore: "loadingMore",
            showLoading: "showLoading",
            error: "error",
          }
        : null);
    this._gen = 0;
    this._cancelDelay = null;
    this.loading = false;
    this.loadingMore = false;
    this.showLoading = false;
    this.error = null;
  }

  _sync(cx: KeepCx | null = null): void {
    if (this._view && this._fields) {
      if (this._fields.loading) this._view[this._fields.loading] = this.loading;
      if (this._fields.loadingMore) this._view[this._fields.loadingMore] = this.loadingMore;
      if (this._fields.showLoading) this._view[this._fields.showLoading] = this.showLoading;
      if (this._fields.error) this._view[this._fields.error] = this.error;
    }
    if (this._onUpdate) {
      try {
        this._onUpdate(this, cx);
      } catch {}
    }
    if (!this._view?._closed) {
      try {
        cx?.notify?.();
      } catch {}
    }
  }

  cancel(): void {
    this._gen++;
    if (this._cancelDelay) {
      this._cancelDelay();
      this._cancelDelay = null;
    }
    this.loading = false;
    this.loadingMore = false;
    this.showLoading = false;
    this._sync(null);
  }

  isStale(gen: number): boolean {
    return this._gen !== gen || Boolean(this._view?._closed);
  }

  async run<T = any>(
    fn: (isStale: () => boolean) => Promise<T>,
    {
      cx = null,
      showLoadingDelayMs = 0,
      keepErrorUntilSettled = false,
      notifyOnStart = true,
    }: {
      cx?: KeepCx | null;
      showLoadingDelayMs?: number;
      keepErrorUntilSettled?: boolean;
      notifyOnStart?: boolean;
    } = {}
  ): Promise<{ stale: boolean; value?: T; error?: unknown }> {
    const gen = ++this._gen;
    if (this._cancelDelay) {
      this._cancelDelay();
      this._cancelDelay = null;
    }
    const prevError = this.error;
    this.loading = true;
    this.loadingMore = false;
    this.showLoading = showLoadingDelayMs <= 0;
    if (!keepErrorUntilSettled) {
      this.error = null;
    }
    const shouldNotifyStart = notifyOnStart || this.showLoading || prevError !== this.error;
    this._sync(shouldNotifyStart ? cx : null);

    if (showLoadingDelayMs > 0) {
      this._cancelDelay = scheduleSafeTimer(showLoadingDelayMs, () => {
        this._cancelDelay = null;
        if (this._gen === gen && this.loading && !this._view?._closed) {
          this.showLoading = true;
          this._sync(cx);
        }
      });
    }

    try {
      const val = await fn(() => this.isStale(gen));
      if (this.isStale(gen)) return { stale: true, value: val };
      if (this._cancelDelay) {
        this._cancelDelay();
        this._cancelDelay = null;
      }
      this.loading = false;
      this.showLoading = false;
      this.error =
        val && typeof val === "object" && (val as Record<string, any>).error
          ? String((val as Record<string, any>).error)
          : null;
      this._sync(cx);
      return { stale: false, value: val };
    } catch (err: any) {
      if (this.isStale(gen)) return { stale: true, error: err };
      if (this._cancelDelay) {
        this._cancelDelay();
        this._cancelDelay = null;
      }
      this.loading = false;
      this.showLoading = false;
      this.error = err?.message || String(err || "Error");
      this._sync(cx);
      return { stale: false, error: err };
    }
  }

  async runAppend<T = any>(
    fn: (isStale: () => boolean) => Promise<T>,
    { cx = null }: { cx?: KeepCx | null } = {}
  ): Promise<{ skipped?: boolean; stale?: boolean; value?: T; error?: unknown }> {
    if (this.loading || this.loadingMore) return { skipped: true };
    const gen = this._gen;
    this.loadingMore = true;
    this.error = null;
    this._sync(cx);
    try {
      const val = await fn(() => this.isStale(gen));
      if (this.isStale(gen)) return { stale: true, value: val };
      this.loadingMore = false;
      this.error =
        val && typeof val === "object" && (val as Record<string, any>).error
          ? String((val as Record<string, any>).error)
          : null;
      this._sync(cx);
      return { stale: false, value: val };
    } catch (err: any) {
      if (this.isStale(gen)) return { stale: true, error: err };
      this.loadingMore = false;
      this.error = err?.message || String(err || "Error");
      this._sync(cx);
      return { stale: false, error: err };
    }
  }
}

export function normalizeKey(ev: any): NormalizedKey {
  const ks = ev?.keystroke || ev || {};
  const mods = ks.modifiers || ev?.modifiers || {};
  const key = String(ks.key || ev?.key || "").toLowerCase();
  const control = Boolean(mods.control || mods.ctrl);
  const alt = Boolean(mods.alt || mods.option);
  const platform = Boolean(mods.platform || mods.cmd || mods.command || mods.meta || mods.super);
  const shift = Boolean(mods.shift);
  const hasModifier = control || alt || platform || Boolean(mods.function);
  return { key, control, alt, shift, platform, hasModifier, unmodified: !hasModifier };
}

const _inputFocusState = new WeakMap<object, boolean>();
const _inputChangeState = new WeakMap<object, { seq: number; listeners: Array<(ev: any, cx: any) => void> }>();

export function onInputChange<T extends InputState | null | undefined>(
  input: T,
  handler: (ev: any, cx: Context) => void
): boolean {
  if (!input || typeof input !== "object" || typeof handler !== "function") return false;
  const inpAny = input as Record<string, any>;
  if (typeof inpAny.on !== "function") return false;
  let state = _inputChangeState.get(input);
  if (!state) {
    state = { seq: 0, listeners: [] };
    _inputChangeState.set(input, state);
  }
  const st = state;
  const ok = inpAny.on("change", (ev: any, cx: Context) => {
    st.seq += 1;
    handler(ev, cx);
  });
  if (ok === false) return false;
  st.listeners.push(handler);
  return true;
}

/** The focused input outside dialogs, by the name its mod gave it. */
export const FOCUSED_FIELD_KEY = "keep.focusedField";

/** Call when releasing a named input: a released input sends no blur event. */
export function clearFocusedField(field: string): void {
  if (shared(FOCUSED_FIELD_KEY) === field) setShared(FOCUSED_FIELD_KEY, null);
}

/** The host moves focus within a few frames of a press; this waits until it is done. */
const KEYBOARD_RECLAIM_MS = 120;

/**
 * For a view that covers the terminal. On a press outside the view the host moves focus toward its
 * selected pane, and with that pane hidden no key binding runs until something else takes focus.
 * Takes the keyboard back, unless a dialog, a popup or another input has it by then.
 */
export function keepKeyboardAfterPress(
  scope: ViewScope | null,
  handle: FocusHandle | null,
  ev: MouseButtonEvent,
  coversTerminal: () => boolean
): void {
  const at = ev?.local_position;
  const box = ev?.bounds;
  // Pressed something drawn over the view, such as the host's command palette.
  if (at && box && at.x >= 0 && at.x < box.width && at.y >= 0 && at.y < box.height) return;
  scope?.after(KEYBOARD_RECLAIM_MS, () => {
    if (!coversTerminal() || shared(FOCUSED_FIELD_KEY)) return;
    if ((shared("keep.activePopup") as { open?: boolean } | null)?.open) return;
    if (Object.keys((shared(OPEN_DIALOGS_KEY) as Record<string, string> | null) || {}).length > 0) return;
    handle?.focus();
  });
}

interface TrackInputFocusOpts {
  initialFocused?: boolean;
  notify?: boolean;
  /** Name for an input outside dialogs, so `keepKeyboardAfterPress` in another mod leaves it focused. */
  field?: string | null;
  onFocus?: ((ev: any, cx: Context) => void) | null;
  onBlur?: ((ev: any, cx: Context) => void) | null;
}

/**
 * Tracks live InputState focus via gpui-base focus/blur events since
 * gpui-kit InputState exposes no is_focused()/focused() method.
 */
function trackInputFocus<T extends InputState | null | undefined>(
  input: T,
  { initialFocused = false, notify = true, field = null, onFocus = null, onBlur = null }: TrackInputFocusOpts = {}
): T {
  if (!input || typeof input !== "object") return input;
  const inpAny = input as Record<string, any>;
  if (!_inputFocusState.has(input)) {
    _inputFocusState.set(input, Boolean(initialFocused));
    if (initialFocused && field) setShared(FOCUSED_FIELD_KEY, field);
    if (typeof inpAny.on === "function") {
      try {
        inpAny.on("focus", (ev: any, cx: Context) => {
          _inputFocusState.set(input, true);
          if (field) setShared(FOCUSED_FIELD_KEY, field);
          onFocus?.(ev, cx);
          if (notify) cx?.notify?.();
        });
      } catch {}
      try {
        inpAny.on("blur", (ev: any, cx: Context) => {
          _inputFocusState.set(input, false);
          if (field) clearFocusedField(field);
          onBlur?.(ev, cx);
          if (notify) cx?.notify?.();
        });
      } catch {}
    }
  } else if (initialFocused) {
    _inputFocusState.set(input, true);
  }
  return input;
}

/** The caret stands at the start of the text: a thin space keeps it off the placeholder's first letter. */
const CARET_GAP = "\u2009";

/** A text input that knows whether it has the focus. Creates a host handle: call it from `init` or a handler. */
export function newTextInput(
  { placeholder, value }: { placeholder: string; value?: string },
  focus?: TrackInputFocusOpts
): InputState {
  return trackInputFocus(InputState.new({ placeholder: CARET_GAP + placeholder, value }), focus);
}

export function setInputFocusTracked(input: InputState | null | undefined, focused: boolean): boolean {
  if (!input || typeof input !== "object") return false;
  const val = Boolean(focused);
  _inputFocusState.set(input, val);
  return val;
}

export function isInputFocused(input: InputState | null | undefined, cx: KeepCx | null = null): boolean {
  if (!input || typeof input !== "object") return false;
  if (_inputFocusState.has(input)) return Boolean(_inputFocusState.get(input));
  const inpAny = input as Record<string, any>;
  try {
    if (typeof inpAny.is_focused === "function" && inpAny.is_focused(cx)) return true;
    if (typeof inpAny.focused === "function" && inpAny.focused(cx)) return true;
  } catch {}
  return false;
}

/** An input whose placeholder must follow the display language. */
export interface LocalizedInput {
  get: () => InputState | null | undefined;
  /** Builds the replacement with a freshly translated placeholder, listeners included. */
  make: (value: string, focused: boolean) => InputState;
  set: (next: InputState) => void;
}

/**
 * The host fixes a placeholder when the input is created, so a language change needs a new input.
 * Call once in `init` after creating the inputs, then call the returned function on every render:
 * it swaps the inputs outside render, keeps text and focus, and releases the old ones.
 */
export function createPlaceholderSync(scope: ViewScope | null | undefined, inputs: LocalizedInput[]): () => void {
  let locale = getActiveLocale();
  let pending = false;
  return () => {
    if (pending || !scope || scope.closed || getActiveLocale() === locale) return;
    if (typeof checking === "function" && checking()) return;
    pending = true;
    const task = scope.spawn(async (cx, isClosed) => {
      await cx.sleep(0);
      pending = false;
      if (isClosed()) return;
      // Set first: a `make` that throws must not retry on every render.
      locale = getActiveLocale();
      for (const field of inputs) {
        const old = field.get();
        if (!old) continue;
        const focused = isInputFocused(old);
        const next = field.make(old.value(), focused);
        field.set(next);
        if (focused) next.focus();
        old.release();
      }
      cx.notify();
    });
    if (!task) pending = false;
  };
}

export function anyInputFocused(inputs: Array<InputState | null | undefined>, cx: KeepCx | null = null): boolean {
  if (!Array.isArray(inputs)) return false;
  for (const inp of inputs) {
    if (isInputFocused(inp, cx)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Palette & Theme Tokens (WCAG AA >= 4.5:1 Verified)
// ---------------------------------------------------------------------------

function isHexDark(hex: unknown): boolean {
  if (typeof hex !== "string") return true;
  const h = hex.replace("#", "");
  if (h.length < 6) return true;
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return true;
  return 0.299 * r + 0.587 * g + 0.114 * b < 128;
}

function parseHexRgba(hex: unknown): { r: number; g: number; b: number; a: number } | null {
  if (typeof hex !== "string") return null;
  let h = hex.trim().replace(/^#/, "");
  if (h.length === 3 || h.length === 4) {
    h = h
      .split("")
      .map((ch) => ch + ch)
      .join("");
  }
  if (h.length !== 6 && h.length !== 8) return null;
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) return null;
  return { r, g, b, a: Math.max(0, Math.min(1, a)) };
}

function toHexByte(n: number): string {
  return Math.max(0, Math.min(255, Math.round(n)))
    .toString(16)
    .padStart(2, "0");
}

function toHex6(r: number, g: number, b: number): Color {
  return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
}

export function withAlpha(hex: string, alpha: number, fallback: Color = "#ffffff"): Color {
  const p = parseHexRgba(hex) || parseHexRgba(fallback) || { r: 255, g: 255, b: 255, a: 1 };
  const a = Math.max(0, Math.min(1, alpha));
  return `${toHex6(p.r, p.g, p.b)}${toHexByte(a * 255)}`;
}

function compositeHex(fgHex: unknown, bgHex: unknown, fallback: Color = "#08090b"): Color {
  const bg = parseHexRgba(bgHex) || parseHexRgba(fallback) || { r: 8, g: 9, b: 11, a: 1 };
  const fg = parseHexRgba(fgHex);
  if (!fg) return toHex6(bg.r, bg.g, bg.b);
  if (fg.a >= 0.999) return toHex6(fg.r, fg.g, fg.b);
  return toHex6(bg.r + (fg.r - bg.r) * fg.a, bg.g + (fg.g - bg.g) * fg.a, bg.b + (fg.b - bg.b) * fg.a);
}

function resolveColor(raw: unknown, bgHex: Color, fallback: Color): Color {
  if (typeof raw !== "string" || !parseHexRgba(raw)) return fallback;
  return compositeHex(raw, bgHex, fallback);
}

export function mixHex(baseHex: Color, tintHex: Color, weight: number): Color {
  const base = parseHexRgba(compositeHex(baseHex, "#08090b")) || { r: 8, g: 9, b: 11, a: 1 };
  const tint = parseHexRgba(compositeHex(tintHex, baseHex)) || base;
  const w = Math.max(0, Math.min(1, weight));
  return toHex6(base.r + (tint.r - base.r) * w, base.g + (tint.g - base.g) * w, base.b + (tint.b - base.b) * w);
}

function hexLuminance(hex: string): number {
  const p = parseHexRgba(hex);
  if (!p) return 0;
  const ch = [p.r, p.g, p.b].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}

function hexContrast(aHex: string, bHex: string): number {
  const l1 = hexLuminance(aHex);
  const l2 = hexLuminance(bHex);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function deriveTintedSurface(surfaceHex: Color, tintHex: Color, fgTextHex: Color, initialWeight: number): Color {
  for (const factor of [1, 0.78, 0.56, 0.35, 0]) {
    const cand = factor === 0 ? surfaceHex : mixHex(surfaceHex, tintHex, initialWeight * factor);
    if (hexContrast(fgTextHex, cand) >= 4.55) return cand;
  }
  return surfaceHex;
}

function pickContrastColor(candidates: Array<unknown>, bgList: Color[], fallback: Color): Color {
  for (const raw of candidates) {
    if (typeof raw !== "string") continue;
    const c6 = compositeHex(raw, bgList[0] || "#08090b");
    if (bgList.every((bg) => hexContrast(c6, bg) >= 4.55)) return c6;
  }
  return fallback;
}

let _paletteCacheKey = "";
let _paletteCacheObj: ThemePalette | null = null;

export function C(): ThemePalette {
  if (_frameSnap?.palette) return _frameSnap.palette;
  const tTok = (frameTheme() || {}) as Record<string, Color | undefined>;
  const hs = frameHostSettings();
  const isDark = typeof hs?.dark === "boolean" ? hs.dark : isHexDark(tTok.background || "#09090b");
  const key = [
    isDark ? 1 : 0,
    tTok.canvas || "",
    tTok.chrome || "",
    tTok.surface || "",
    tTok.background || "",
    tTok.popover || "",
    tTok.raised || "",
    tTok.hover || "",
    tTok.selected || "",
    tTok.border || "",
    tTok.input || "",
    tTok.foreground || "",
    tTok.muted || "",
    tTok.text_muted || "",
    tTok.dim || "",
    tTok.disabled || "",
    tTok.rule_on_popover || "",
    tTok.blocked_surface || "",
    tTok.accent || "",
    tTok.accent_text || "",
    tTok.accent_foreground || "",
    tTok.ring || "",
    tTok.solid || "",
    tTok.solid_foreground || "",
    tTok.working || "",
    tTok.blocked || "",
    tTok.done || "",
    tTok.error || "",
    tTok.violet || "",
    tTok.indigo || "",
  ].join("|");
  if (_paletteCacheKey === key && _paletteCacheObj) {
    return _paletteCacheObj;
  }

  const defaultBg: Color = isDark ? "#08090b" : "#ffffff";
  const baseBg = resolveColor(tTok.background, defaultBg, defaultBg);
  const surface = resolveColor(tTok.surface, baseBg, baseBg);
  const canvas = resolveColor(tTok.canvas, baseBg, baseBg);
  const chrome = resolveColor(tTok.chrome, surface, isDark ? "#0e1016" : "#f2f4f8");
  const popover = resolveColor(tTok.popover, surface, isDark ? "#141821" : "#ffffff");
  const raised = resolveColor(tTok.raised, surface, isDark ? "#1f2634" : "#e6eaf1");
  const hover = resolveColor(tTok.hover, surface, isDark ? "#252d3c" : "#dde3ed");
  const selected = resolveColor(tTok.selected, surface, isDark ? "#223355" : "#cbdcf7");
  const rawBorder: Color =
    typeof tTok.border === "string" && tTok.border.startsWith("#")
      ? (tTok.border as Color)
      : isDark
        ? "#1c212c"
        : "#dde2ec";
  const borderOpaque = compositeHex(rawBorder, surface, isDark ? "#1c212c" : "#dde2ec");
  const fg = resolveColor(tTok.foreground, surface, isDark ? "#f3f4f6" : "#111827");
  // The host paints every placeholder in the theme's `muted`, so Keep's themes set that to a hint tone
  // and name the color of secondary text `text_muted`.
  const muted = resolveColor(tTok.text_muted || tTok.muted, surface, isDark ? "#b6bdc9" : "#3f4957");
  const dim = resolveColor(tTok.dim, surface, isDark ? "#9aa3b2" : "#525965");
  // About 3:1 on popover and chrome: readable, but clearly apart from `dim` and `muted`.
  const disabled = resolveColor(tTok.disabled, popover, mixHex(popover, dim, isDark ? 0.58 : 0.7));

  const accent = resolveColor(tTok.accent, surface, isDark ? "#2563eb" : "#1d4ed8");
  // The track shows as well as a button does. The chosen fill is the same grey with more ink, and no hue:
  // with no line to mark it, it must stand apart from the track, `chrome` and `popover` on its own.
  const segTrack = isDark ? raised : mixHex(raised, fg, 0.02);
  const segOn = mixHex(raised, fg, isDark ? 0.12 : 0.16);
  const chosen = mixHex(raised, fg, 0.08);
  const accentTextFallback = isDark ? (tTok.accent ? accent : "#60a5fa") : accent;
  const accentText = pickContrastColor(
    [tTok.accent_text, accentTextFallback, isDark ? mixHex(accent, "#ffffff", 0.45) : mixHex(accent, "#000000", 0.25)],
    [surface, chrome, popover, raised, selected],
    isDark ? "#60a5fa" : "#1d4ed8"
  );
  const accentFg = resolveColor(tTok.accent_foreground, accent, "#ffffff");
  const ring = tTok.ring ? resolveColor(tTok.ring, surface, accent) : isDark ? mixHex(accent, fg, 0.16) : accent;
  const inputBg = resolveColor(tTok.input, surface, chrome);
  const solid = resolveColor(tTok.solid, surface, isDark ? "#f3f4f6" : "#111827");
  const solidFg = resolveColor(tTok.solid_foreground, solid, isDark ? "#08090b" : "#ffffff");

  const working = pickContrastColor([tTok.working], [surface, popover, chrome], isDark ? "#38bdf8" : "#075e8f");
  const blocked = pickContrastColor([tTok.blocked], [surface, popover, chrome], isDark ? "#f59e0b" : "#92400e");
  const done = pickContrastColor([tTok.done], [surface, popover, chrome], isDark ? "#34d399" : "#065f46");
  const error = pickContrastColor([tTok.error], [surface, popover, chrome], isDark ? "#f87171" : "#b91c1c");
  const errorFg: Color = isHexDark(error) ? "#ffffff" : baseBg;
  const violet = pickContrastColor([tTok.violet], [surface, popover, chrome], isDark ? "#c084fc" : "#7e22ce");
  const indigo = pickContrastColor(
    [tTok.indigo, mixHex(accentText, violet, 0.45)],
    [surface, popover, chrome],
    isDark ? "#939dfc" : "#4338ca"
  );

  const out: ThemePalette = {
    isDark,
    canvas,
    chrome,
    well: isDark ? canvas : chrome,
    surface,
    background: baseBg,
    popover,
    raised,
    hover,
    selected,
    segTrack,
    segOn,
    chosen,
    segHover: isDark ? hover : mixHex(segTrack, fg, 0.07),
    active: mixHex(selected, accent, isDark ? 0.12 : 0.1),
    btnBg: raised,
    inputBg,
    scrim: isDark ? "#020308a8" : withAlpha(fg, 0.29),
    rimTop: isDark ? "#ffffff20" : "#ffffffeb",
    floatEdge: isDark ? "#ffffff1a" : withAlpha(fg, 0.12),
    border: rawBorder,
    borderSubtle: mixHex(surface, borderOpaque, 0.55),
    borderStrong: mixHex(borderOpaque, fg, isDark ? 0.18 : 0.16),
    ruleOnPopover: resolveColor(
      tTok.rule_on_popover,
      popover,
      isDark ? mixHex(popover, fg, 0.08) : mixHex(popover, borderOpaque, 0.75)
    ),
    focusBorder: ring,
    input: inputBg,
    // Dark chrome is almost black, so a field on it is lighter than the bar, not darker.
    inputOnChrome: isDark ? mixHex(chrome, fg, 0.06) : canvas,
    fg,
    muted,
    dim,
    disabled,
    accent,
    accentText,
    accentFg,
    // The hue of `selected`, one step closer to the page.
    accentSurface: deriveTintedSurface(surface, selected, accentText, 0.75),
    accentBorder: mixHex(surface, accent, isDark ? 0.42 : 0.48),
    solid,
    solidFg,
    selRail: ring,
    working,
    workingSurface: deriveTintedSurface(surface, working, working, isDark ? 0.16 : 0.14),
    blocked,
    blockedSurface: tTok.blocked_surface
      ? resolveColor(tTok.blocked_surface, surface, surface)
      : deriveTintedSurface(surface, blocked, blocked, isDark ? 0.16 : 0.16),
    blockedBorder: mixHex(surface, blocked, isDark ? 0.4 : 0.48),
    done,
    doneSurface: deriveTintedSurface(surface, done, done, isDark ? 0.16 : 0.14),
    diffAdd: done,
    diffDel: error,
    error,
    errorFg,
    errorSurface: deriveTintedSurface(surface, error, error, isDark ? 0.18 : 0.13),
    violet,
    violetSurface: deriveTintedSurface(surface, violet, violet, isDark ? 0.18 : 0.13),
    indigo,
    indigoSurface: deriveTintedSurface(surface, indigo, indigo, isDark ? 0.18 : 0.13),
    indigoSoft: deriveTintedSurface(surface, indigo, indigo, isDark ? 0.1 : 0.08),
    sleeping: dim,
    sleepingSurface: mixHex(surface, chrome, 0.65),
  };

  _paletteCacheKey = key;
  _paletteCacheObj = out;
  if (_frameSnap) _frameSnap.palette = out;
  return out;
}

// ---------------------------------------------------------------------------
// Truncation & Flex Layout Primitives
// ---------------------------------------------------------------------------

/** The width limit that lets labels of `wants` share `room`: short ones stay whole, long ones get
 *  equal shares, and nothing goes below `min` or above `max`. */
export function fairTextWidth(wants: number[], room: number, min: number, max: number): number {
  const sorted = wants.map((w) => Math.min(w, max)).sort((a, b) => a - b);
  let left = room;
  for (let i = 0; i < sorted.length; i++) {
    const share = left / (sorted.length - i);
    if (sorted[i] > share) return Math.max(min, Math.floor(share));
    left -= sorted[i];
  }
  return max;
}

export function flexTruncateText(
  text: unknown,
  {
    size = UI.fsBody,
    color = null,
    weight = null,
    fontWeight = null,
    fontFamily = null,
    align = "left",
    flex = true,
    maxW = null,
    childEl = null,
  }: {
    size?: number;
    color?: Color | null;
    weight?: string | null;
    fontWeight?: string | null;
    fontFamily?: string | null;
    align?: "left" | "right" | string;
    flex?: boolean;
    maxW?: number | null;
    childEl?: Element | null;
  } = {}
): Element {
  const effWeight = fontWeight || weight;
  let inner =
    childEl ||
    div()
      .text_size(size)
      .truncate()
      .child(String(text ?? ""));
  if (!childEl && color) inner = inner.text_color(color);
  if (!childEl && effWeight === "semibold") inner = inner.font_semibold();
  else if (!childEl && effWeight === "medium") inner = inner.font_medium();
  if (!childEl && fontFamily) inner = inner.font_family(fontFamily);
  if (!childEl && align === "right") inner = inner.text_right();
  let wrap = flex ? div().flex_1().min_w(0).overflow_hidden() : div().min_w(0).overflow_hidden();
  if (maxW != null) wrap = wrap.max_w(maxW);
  if (align === "right") wrap = wrap.flex().justify_end();
  return wrap.child(inner);
}

export function flexRowClipped({
  id = null,
  gap = 6,
  itemsCenter = true,
  px = null,
  py = null,
  bg = null,
  h = null,
  children = [],
}: {
  id?: string | null;
  gap?: number;
  itemsCenter?: boolean;
  px?: number | null;
  py?: number | null;
  bg?: Color | null;
  h?: number | null;
  children?: Element[];
} = {}): Element {
  let row = h_flex().w_full().min_w(0).overflow_hidden().gap(gap);
  if (itemsCenter) row = row.items_center();
  if (id) row = row.id(id);
  if (px != null) row = row.px(px);
  if (py != null) row = row.py(py);
  if (bg) row = row.bg(bg);
  if (h != null) row = row.h(h);
  if (Array.isArray(children) && children.length > 0) row = row.children(children);
  return row;
}

// ---------------------------------------------------------------------------
// Shared Option B (Carbon-Style) & Shadow Primitives
// ---------------------------------------------------------------------------

function registerTextFieldPrimitive(
  id: string,
  input: InputState,
  opts: {
    cx?: KeepCx | Context | null;
    focused?: boolean;
    label?: string | null;
    placeholder?: string | null;
    onKeyDown?: ((ev: KeyEvent, cx: Context) => void) | null;
    onChange?: ((nextValue: string) => void) | null;
    enabled?: boolean;
    visible?: boolean;
    allow?: UiAllowFn<any>;
    meta?: Record<string, unknown>;
  }
): UiPrimitiveInstance<any, any> | null {
  if (!id || !input) return null;
  let value = "";
  let focused = Boolean(opts.focused);
  if (_qaFrame) {
    try {
      value = typeof input.value === "function" ? String(input.value() ?? "") : "";
    } catch {}
    focused = opts.focused ?? isInputFocused(input, opts.cx ?? null);
  }
  const applyTextValue = (next: string, m: UiActionMeta): void => {
    const cur = typeof input.value === "function" ? String(input.value() ?? "") : "";
    if (next === cur) return;
    const st = typeof input === "object" ? _inputChangeState.get(input) : undefined;
    const beforeSeq = st?.seq ?? 0;
    input.set_value?.(next);
    if (st && st.seq === beforeSeq) {
      const cxArg = (m.cx ?? {}) as Context;
      for (const listener of [...st.listeners]) {
        listener({}, cxArg);
      }
    }
    opts.onChange?.(next);
    m.cx?.notify?.();
  };
  return mountPrimitive(id, createTextField, {
    label: opts.label ?? null,
    placeholder: opts.placeholder ?? null,
    value,
    focused,
    enabled: opts.enabled ?? true,
    allow: opts.allow,
    meta: opts.meta,
    onSetValue: (text: string, typeOpts: { replace: boolean }, m: UiActionMeta) => {
      const cur = typeof input.value === "function" ? String(input.value() ?? "") : "";
      const next = typeOpts.replace ? text : cur + text;
      applyTextValue(next, m);
    },
    onClear: (m: UiActionMeta) => {
      applyTextValue("", m);
    },
    onFocus: (m: UiActionMeta) => {
      try {
        input.focus?.();
        setInputFocusTracked(input, true);
      } catch {}
      m.cx?.notify?.();
    },
    onBlur: (m: UiActionMeta) => {
      try {
        (input as any).blur?.();
        setInputFocusTracked(input, false);
      } catch {}
      m.cx?.notify?.();
    },
    ...(opts.onKeyDown
      ? {
          onKey: (key: string, m: UiActionMeta) => opts.onKeyDown?.(resolveKeyEvent(key, m), (m.cx ?? {}) as Context),
        }
      : {}),
  });
}

export interface ZedInteractiveSpec {
  id: string;
  role?: QaNodeRole;
  label?: string | null;
  value?: string | boolean | number | null;
  enabled?: boolean;
  visible?: boolean;
  selected?: boolean;
  checked?: boolean;
  focused?: boolean;
  focusHandle?: FocusHandle | null;
  cx?: KeepCx | Context | null;
  keyContext?: string | null;
  actions?: Array<{ name: string; handler: (ev: any, cx: Context) => void }>;
  cursorPointer?: boolean;
  hoverParentId?: string | null;
  requiresHover?: boolean;
  confirmRequired?: boolean;
  stopProp?: boolean;
  /** False keeps a clickable surface that is not a control of its own out of the Tab order. */
  tabStop?: boolean;
  /** Focus outline color for a control on a strong fill. Default `c.focusBorder`. */
  focusColor?: Color | null;
  meta?: Record<string, unknown>;
  allow?: UiAllowFn<any>;
  onClick?: ((ev: ClickEvent, cx: Context) => void) | null;
  onDoubleClick?: ((ev: any, cx: Context) => void) | null;
  onRightClick?: ((ev: MouseButtonEvent, cx: Context) => void) | null;
  onMiddleClick?: ((ev: MouseButtonEvent, cx: Context) => void) | null;
  onMouseDownLeft?: ((ev: MouseButtonEvent, cx: Context) => void) | null;
  onMouseDownOut?: ((ev: MouseButtonEvent, cx: Context) => void) | null;
  onWindowMouseMove?: ((ev: any, cx: Context) => void) | null;
  onWindowMouseUp?: ((ev: any, cx: Context) => void) | null;
  onHover?: ((hovered: boolean, cx: Context) => void) | null;
  onFocus?: ((cx: Context) => void) | null;
  onBlur?: ((cx: Context) => void) | null;
  onKeyDown?: ((ev: KeyEvent, cx: Context) => void) | null;
}

export function zedInteractive(el: Element, spec: ZedInteractiveSpec): Element {
  let out = el.id(spec.id);
  const enabled = spec.enabled !== false;
  let isFocused = Boolean(spec.focused);
  if (_qaFrame && !spec.focused && spec.focusHandle && spec.cx) {
    try {
      isFocused = Boolean(
        typeof (spec.focusHandle as any).is_focused === "function" && (spec.focusHandle as any).is_focused(spec.cx)
      );
    } catch {}
  }
  const prim = mountPrimitive(spec.id, createAction, {
    role: spec.role || "button",
    label: spec.label ?? null,
    value: spec.value ?? null,
    enabled,
    visible: spec.visible !== false,
    selected: spec.selected,
    checked: spec.checked,
    focused: isFocused,
    hoverParentId: spec.hoverParentId,
    requiresHover: spec.requiresHover,
    confirmRequired: spec.confirmRequired,
    meta: spec.meta,
    allow: spec.allow,
    onClick: spec.onClick
      ? (m: UiActionMeta) => spec.onClick?.((m.ev ?? {}) as ClickEvent, (m.cx ?? {}) as Context)
      : null,
    onDoubleClick: spec.onDoubleClick
      ? (m: UiActionMeta) => spec.onDoubleClick?.(m.ev ?? {}, (m.cx ?? {}) as Context)
      : null,
    onRightClick: spec.onRightClick
      ? (m: UiActionMeta) => spec.onRightClick?.((m.ev ?? {}) as MouseButtonEvent, (m.cx ?? {}) as Context)
      : null,
    onMiddleClick: spec.onMiddleClick
      ? (m: UiActionMeta) => spec.onMiddleClick?.((m.ev ?? {}) as MouseButtonEvent, (m.cx ?? {}) as Context)
      : null,
    onMouseDownLeft: spec.onMouseDownLeft
      ? (m: UiActionMeta) => spec.onMouseDownLeft?.((m.ev ?? {}) as MouseButtonEvent, (m.cx ?? {}) as Context)
      : null,
    onMouseDownOut: spec.onMouseDownOut
      ? (m: UiActionMeta) => spec.onMouseDownOut?.((m.ev ?? {}) as MouseButtonEvent, (m.cx ?? {}) as Context)
      : null,
    onHover: spec.onHover ? (hov: boolean, m: UiActionMeta) => spec.onHover?.(hov, (m.cx ?? {}) as Context) : null,
    onFocus: spec.onFocus
      ? (m: UiActionMeta) => spec.onFocus?.((m.cx ?? {}) as Context)
      : spec.focusHandle
        ? () => spec.focusHandle?.focus?.()
        : null,
    onBlur: spec.onBlur ? (m: UiActionMeta) => spec.onBlur?.((m.cx ?? {}) as Context) : null,
    onKey: spec.onKeyDown
      ? (key: string, m: UiActionMeta) => spec.onKeyDown?.(resolveKeyEvent(key, m), (m.cx ?? {}) as Context)
      : null,
  });

  if (spec.cursorPointer ?? (enabled && Boolean(spec.onClick || spec.onDoubleClick || spec.onRightClick))) {
    out = out.cursor_pointer();
  }
  if (spec.focusHandle) out = out.track_focus(spec.focusHandle);
  if (spec.keyContext) out = out.key_context(spec.keyContext);
  if (spec.actions) {
    for (const actSpec of spec.actions) {
      out = out.on_action(actSpec.name, actSpec.handler);
    }
  }
  if (enabled && (spec.stopProp || spec.onMouseDownLeft)) {
    out = out.on_mouse_down("left", (ev, cx) => {
      if (spec.stopProp) cx?.stop_propagation?.();
      if (spec.onMouseDownLeft) {
        prim.invoke("mouse_down_left", {}, { ev, cx, source: "user" });
      }
    });
  }
  if (enabled && (spec.onClick || spec.onDoubleClick)) {
    out = out.on_click((ev, cx) => {
      if (spec.stopProp) cx?.stop_propagation?.();
      if (spec.onDoubleClick && (ev as any)?.click_count >= 2) {
        prim.invoke("double_click", {}, { ev, cx, source: "user" });
      } else if (spec.onClick) {
        prim.invoke("click", {}, { ev, cx, source: "user" });
      }
    });
  }
  if (enabled && spec.onMiddleClick) {
    out = out.on_mouse_down("middle", (ev, cx) => {
      cx?.stop_propagation?.();
      prim.invoke("middle_click", {}, { ev, cx, source: "user" });
    });
  }
  if (enabled && spec.onRightClick) {
    out = out.on_mouse_down("right", (ev, cx) => {
      cx?.stop_propagation?.();
      prim.invoke("right_click", {}, { ev, cx, source: "user" });
    });
  }
  if (spec.onMouseDownOut) {
    out = out.on_mouse_down_out((ev, cx) => {
      prim.invoke("dismiss", {}, { ev, cx, source: "user" });
    });
  }
  if (spec.onWindowMouseMove) out = out.on_window_mouse_move(spec.onWindowMouseMove);
  if (spec.onWindowMouseUp) out = out.on_window_mouse_up("left", spec.onWindowMouseUp);
  if (spec.onHover) {
    out = out.on_hover((hov, cx) => {
      prim.invoke("hover", { value: Boolean(hov) }, { cx, source: "user" });
    });
  }
  if (spec.onKeyDown) {
    out = out.on_key_down((ev, cx) => {
      prim.invoke("key", { key: String((ev as any)?.key ?? "") }, { ev, cx, source: "user" });
    });
  }
  if (enabled && spec.onClick && spec.visible !== false && !spec.requiresHover && spec.tabStop !== false) {
    out = withFocusStop(out, spec.id, (cx) => void prim.invoke("click", {}, { cx, source: "user" }), {
      color: spec.focusColor,
    });
  }
  return out;
}

/**
 * The 2px bottom line of the text field that has the keyboard, laid over it so the text does not move.
 * Nothing else draws an accent line, so at most one shows at a time.
 */
function focusLine(c: ThemePalette, invalid: boolean): Element {
  return div()
    .absolute()
    .left_0()
    .right_0()
    .bottom_0()
    .border_b(2)
    .border_color(invalid ? c.error : c.focusBorder);
}

function fieldFill(c: ThemePalette, focused: boolean, invalid: boolean, quiet: boolean, onChrome: boolean): Color {
  if (invalid) return c.errorSurface;
  if (quiet && !focused) return "#00000000";
  return onChrome ? c.inputOnChrome : c.inputBg;
}

/** Stands between the tab of a thread and those of its sub-agents. */
export function branchMark(c: ThemePalette, id: string): Element {
  return h_flex()
    .id(id)
    .flex_none()
    .h_full()
    .px(6)
    .items_center()
    .child(svg(I("corner-down-right")).size(UI.iconSm).flex_none().text_color(c.dim));
}

/**
 * One tab. `variant` draws the selected look: "document" (the `canvas` fill of the page below it) for
 * threads, files and sub-agents, "section" (the fill of a chosen chip) for the parts of one view.
 * Children that set no text color of their own follow the tab's.
 */
export function zedTab(
  el: Element,
  { variant = null, ...spec }: Omit<ZedInteractiveSpec, "role"> & { variant?: "document" | "section" | null }
): Element {
  const on = Boolean(spec.selected);
  let themed = el.role("tab").aria_selected(on);
  if (spec.label) themed = themed.accessibility_label(spec.label);
  if (variant) {
    const c = C();
    themed = themed.text_color(on ? c.fg : c.muted);
    themed = themed.bg(on ? (variant === "document" ? c.canvas : c.chosen) : "#00000000");
    if (!on && spec.enabled !== false) {
      themed = themed.hover((sh) => (variant === "document" ? sh.bg(c.hover).text_color(c.fg) : sh.text_color(c.fg)));
    }
  }
  return zedInteractive(themed, { ...spec, role: "tab", cursorPointer: spec.cursorPointer ?? true });
}

/** Controls (`flush: true`) or text at the end of a bar. Text brings its own `UI.inset`. */
export type BarItems = Element | ReadonlyArray<Element | null | undefined | false> | null;

/** The end of a bar: flush controls fill its height and touch each other and the bar's edge. */
function barEnd(items: BarItems): Element {
  const list = (Array.isArray(items) ? items : [items]) as Array<Element | null | undefined | false>;
  return h_flex()
    .flex_none()
    .h_full()
    .items_center()
    .children(list.filter((el): el is Element => Boolean(el)));
}

/**
 * The tabs of a panel or a dialog, in a bar over its content: a tab fills the bar's height, the first
 * starts at its left edge, and `trailing` ends at its right edge. An icon has the color of its label.
 */
export function zedTabStrip(
  c: ThemePalette,
  {
    tabs,
    current,
    onSelect,
    h = UI.dlgHeadH,
    iconOnly = false,
    trailing = null,
  }: {
    tabs: ReadonlyArray<{ value: string; id: string; label: string; icon?: string | null; dot?: Color | null }>;
    current: string;
    onSelect: (value: string, cx: Context) => void;
    h?: number;
    /** Too narrow for labels: they move to tooltips. */
    iconOnly?: boolean;
    trailing?: BarItems;
  }
): Element {
  return h_flex()
    .flex_none()
    .w_full()
    .min_w(0)
    .h(h)
    .items_stretch()
    .border_b(1)
    .border_color(c.border)
    .child(
      h_flex()
        .flex_1()
        .min_w(0)
        .items_stretch()
        .overflow_hidden()
        .children(
          tabs.map(({ value, id, label, icon, dot }) => {
            const on = value === current;
            return zedTab(
              h_flex()
                .relative()
                .flex_initial()
                .min_w(0)
                .px(UI.inset)
                .gap(6)
                .items_center()
                .when(iconOnly, (el) => el.tooltip(label))
                .when(Boolean(icon), (el) =>
                  el.child(
                    svg(I(icon!))
                      .size(UI.icon)
                      .flex_none()
                      .text_color(on ? c.fg : c.muted)
                  )
                )
                .when(!iconOnly, (el) =>
                  el.child(flexTruncateText(label, { size: UI.fsControl, weight: "medium", flex: false }))
                )
                .when(Boolean(dot), (el) => el.child(div().size(6).flex_none().rounded_full().bg(dot!))),
              { variant: "section", id, label, selected: on, onClick: (_e, cx) => onSelect(value, cx) }
            );
          })
        )
    )
    .when(trailing !== null, (el) => el.child(barEnd(trailing)));
}

export function zedListRow(el: Element, spec: Omit<ZedInteractiveSpec, "role"> & { hoverParent?: boolean }): Element {
  return zedInteractive(el, {
    ...spec,
    role: "row",
    cursorPointer: spec.cursorPointer ?? Boolean(spec.onClick || spec.onHover || spec.onRightClick),
  });
}

export function zedDisclosureHeader(
  el: Element,
  spec: {
    id: string;
    label: string;
    expanded: boolean;
    enabled?: boolean;
    stopProp?: boolean;
    meta?: Record<string, unknown>;
    allow?: UiAllowFn<any>;
    onHover?: ((hovered: boolean, cx: Context) => void) | null;
    onToggle: (cx: Context) => void;
  }
): Element {
  const enabled = spec.enabled !== false;
  const prim = mountPrimitive(spec.id, createDisclosure, {
    label: spec.label,
    expanded: spec.expanded,
    enabled,
    allow: spec.allow,
    meta: spec.meta,
    onHover: spec.onHover
      ? (hovered: boolean, m: UiActionMeta) => spec.onHover?.(hovered, (m.cx ?? {}) as Context)
      : null,
    onToggle: (_nextExpanded: boolean, m: UiActionMeta) => spec.onToggle((m.cx ?? {}) as Context),
  });
  let out = el.id(spec.id).role("button").aria_selected(spec.expanded);
  if (spec.label) out = out.accessibility_label(spec.label);
  if (spec.onHover) {
    out = out.on_hover((hov, cx) => {
      prim.invoke("hover", { value: Boolean(hov) }, { cx, source: "user" });
    });
  }
  if (enabled) {
    if (spec.stopProp) {
      out = out.on_mouse_down("left", (_e, cx) => cx?.stop_propagation?.());
    }
    out = out.cursor_pointer().on_click((ev, cx) => {
      if (spec.stopProp) cx?.stop_propagation?.();
      prim.invoke("toggle", {}, { ev, cx, source: "user" });
    });
    out = withFocusStop(out, spec.id, (cx) => void prim.invoke("toggle", {}, { cx, source: "user" }));
  }
  return out;
}

export function zedVirtualList({
  id,
  itemCount,
  rowHeight,
  keyFn,
  renderRange,
  items,
  label = null,
  selectedKey = null,
  scrollHandle = null,
  scrollbar = false,
  scrollX = false,
  opacity = 1,
  allow,
  meta,
  onSelect = null,
  onScrollToItem = null,
}: {
  id: string;
  itemCount: number;
  /** One height for every row, or one per row. */
  rowHeight: number | number[];
  keyFn: (index: number) => string;
  renderRange: (range: { start: number; end: number }) => Element[];
  items: Array<{ key: string; id?: string; label?: string }>;
  label?: string | null;
  selectedKey?: string | null;
  scrollHandle?: any;
  scrollbar?: boolean;
  /** Rows wider than the view: adds a horizontal scrollbar that stays visible. */
  scrollX?: boolean;
  opacity?: number;
  allow?: UiAllowFn<any>;
  meta?: Record<string, unknown>;
  onSelect?: ((key: string, cx: Context) => void) | null;
  onScrollToItem?: ((index: number, itemKey: string | undefined, cx: Context) => void) | null;
}): Element {
  const prim = mountPrimitive(id, createVirtualList, {
    label,
    items: items.map((it) => ({ id: it.id || it.key, key: it.key, label: it.label ?? it.key })),
    allow,
    meta: { selectedKey, ...meta },
    onSelect: onSelect ? (key: string, m: UiActionMeta) => onSelect(key, (m.cx ?? {}) as Context) : null,
    onScrollTo: scrollHandle
      ? (offset: number, m: UiActionMeta) => {
          scrollHandle.scroll_to_item?.(offset);
          m.cx?.notify?.();
        }
      : null,
    onScrollToItem: onScrollToItem
      ? (index: number, itemKey: string | undefined, m: UiActionMeta) =>
          onScrollToItem(index, itemKey, (m.cx ?? {}) as Context)
      : scrollHandle
        ? (index: number, _k: string | undefined, m: UiActionMeta) => {
            scrollHandle.scroll_to_item?.(index);
            m.cx?.notify?.();
          }
        : null,
  });
  // Rows scroll in and out of the tree, so they move with the arrow keys instead of Tab.
  const rows = _ring
    ? (range: { start: number; end: number }) => withoutFocusStops(true, () => renderRange(range))
    : renderRange;
  let listEl: any = v_virtual_list(id, itemCount, rowHeight, keyFn, rows).size_full();
  if (opacity !== 1) listEl = listEl.opacity(opacity);
  if (scrollHandle && typeof listEl.track_scroll === "function") listEl = listEl.track_scroll(scrollHandle);
  if (onSelect) {
    listEl = listEl.on_item_click((key: string, c2: Context) =>
      prim.invoke("select", { itemKey: String(key ?? "") }, { cx: c2, source: "user" })
    );
  }
  if (!scrollbar) return listEl as Element;
  let view = div()
    .relative()
    .size_full()
    .child(listEl as Element)
    .child(zedScrollThumb(id, "vertical"));
  if (scrollX) view = view.child(zedScrollThumb(id, "horizontal"));
  return view;
}

export function zedReorderStrip(
  el: Element,
  spec: {
    id: string;
    qaId?: string | null;
    label?: string | null;
    items: Array<{ key: string; label?: string }>;
    scrollHandle?: any;
    trackScroll?: boolean;
    meta?: Record<string, unknown>;
    onReorder: (fromKey: string, toKey: string, after: boolean, cx: Context) => void;
    onWindowMouseMove?: ((ev: any, cx: Context) => void) | null;
    onWindowMouseUp?: ((ev: any, cx: Context) => void) | null;
    onScrollWheel?: ((ev: any, cx: Context) => void) | null;
    onScrollTo?: ((offset: number, cx: Context) => void) | null;
    onScrollToItem?: ((index: number, itemKey: string | undefined, cx: Context) => void) | null;
  }
): Element {
  let out: any = el.id(spec.id);
  if (spec.trackScroll && spec.scrollHandle && typeof out.track_scroll === "function") {
    out = out.track_scroll(spec.scrollHandle);
  }
  if (spec.onWindowMouseMove) out = out.on_window_mouse_move(spec.onWindowMouseMove);
  if (spec.onWindowMouseUp) out = out.on_window_mouse_up("left", spec.onWindowMouseUp);
  if (spec.onScrollWheel) out = out.on_scroll_wheel(spec.onScrollWheel);

  const qId = spec.qaId ?? spec.id;
  if (_qaFrame && qId) {
    mountPrimitive(qId, createReorder, {
      label: spec.label ?? null,
      items: spec.items,
      meta: spec.meta,
      onReorder: (fromKey: string, toKey: string, after: boolean, m: UiActionMeta) =>
        spec.onReorder(fromKey, toKey, after, (m.cx || {}) as Context),
      onScrollTo: spec.onScrollTo
        ? (offset: number, m: UiActionMeta) => spec.onScrollTo?.(offset, (m.cx || {}) as Context)
        : spec.scrollHandle
          ? (offset: number, m: UiActionMeta) => {
              spec.scrollHandle.scroll_to_item?.(offset);
              m.cx?.notify?.();
            }
          : null,
      onScrollToItem: spec.onScrollToItem
        ? (index: number, itemKey: string | undefined, m: UiActionMeta) =>
            spec.onScrollToItem?.(index, itemKey, (m.cx || {}) as Context)
        : spec.scrollHandle
          ? (index: number, _k: string | undefined, m: UiActionMeta) => {
              spec.scrollHandle.scroll_to_item?.(index);
              m.cx?.notify?.();
            }
          : null,
    });
  }
  return out as Element;
}

export function zedCodeEditor({
  id,
  editorState,
  label = null,
  fontFamily = null,
  fontSize,
  flex = true,
  readOnly = false,
  focused = false,
  onChange = null,
  onKeyDown = null,
  meta,
}: {
  id: string;
  editorState: EditorState | any;
  label?: string | null;
  fontFamily?: string | null;
  fontSize: number;
  flex?: boolean;
  readOnly?: boolean;
  focused?: boolean;
  onChange?: ((nextValue: string) => void) | null;
  onKeyDown?: ((ev: KeyEvent, cx: Context) => void) | null;
  meta?: Record<string, unknown>;
}): Element {
  let el: any = Editor.new(editorState)
    .text_size(fontSize)
    .line_height(`${codeLineH(fontSize)}px`);
  if (fontFamily) el = el.font_family(fontFamily);
  if (flex) el = el.flex_1().min_w(0).w_full();
  if (_qaFrame && id && editorState) {
    let value = "";
    try {
      value =
        typeof editorState.value === "function"
          ? String(editorState.value() ?? "")
          : typeof editorState.text === "function"
            ? String(editorState.text() ?? "")
            : "";
    } catch {}
    mountPrimitive(id, createCodeEditor, {
      label,
      value,
      mode: "editor",
      focused,
      readOnly,
      meta,
      onSetValue: (text: string, typeOpts: { replace: boolean }, m: UiActionMeta) => {
        const cur = typeof editorState.value === "function" ? String(editorState.value() ?? "") : "";
        const next = typeOpts.replace ? text : cur + text;
        editorState.set_value?.(next);
        onChange?.(next);
        m.cx?.notify?.();
      },
      onClear: (m: UiActionMeta) => {
        editorState.set_value?.("");
        onChange?.("");
        m.cx?.notify?.();
      },
      onFocus: (m: UiActionMeta) => {
        editorState.focus?.();
        m.cx?.notify?.();
      },
      onBlur: (m: UiActionMeta) => {
        editorState.blur?.();
        m.cx?.notify?.();
      },
      ...(onKeyDown
        ? { onKey: (key: string, m: UiActionMeta) => onKeyDown(resolveKeyEvent(key, m), (m.cx ?? {}) as Context) }
        : {}),
    });
  }
  return el as Element;
}

export function zedMarkdownView({
  id,
  viewKey,
  markdown,
  label = null,
  selectable = true,
  scrollable = true,
  meta,
}: {
  id: string;
  viewKey: string;
  markdown: string;
  label?: string | null;
  selectable?: boolean;
  scrollable?: boolean;
  meta?: Record<string, unknown>;
}): Element {
  const el = TextView.markdown(viewKey, markdown).selectable(selectable).scrollable(scrollable).size_full();
  if (_qaFrame && id) {
    mountPrimitive(id, createCodeEditor, {
      label: label ?? viewKey,
      value: markdown,
      mode: "markdown",
      readOnly: true,
      meta,
    });
  }
  return el;
}

/** Box and glyph per icon button size. "tray" is for the actions a list row shows on hover. */
const ICON_BTN_SIZES = {
  md: { box: UI.iconBtn, icon: UI.icon },
  tray: { box: UI.iconBtn, h: UI.btnSmH, icon: UI.icon },
  sm: { box: UI.btnSmH, icon: UI.icon },
  xs: { box: 18, icon: UI.iconXs },
} as const;

/** One icon per action and state, the same on every surface. */
export const ACTION_ICON = {
  settle: "tray-down",
  unsettle: "rotate-ccw",
  sleep: "moon",
  resume: "play",
  snooze: "alarm-clock",
  rename: "pencil",
  newThread: "edit",
  needsInput: "message-question",
  needsApproval: "alert-circle",
  planReady: "sparkles",
  pin: "pin",
  unpin: "pin-off",
  archive: "archive",
  restore: "archive-restore",
  delete: "trash",
  markUnread: "circle-dot",
  showInFiles: "folder-tree",
  openFolder: "folder-open",
} as const;

export function zedIconBtn(
  c: ThemePalette,
  {
    id,
    icon,
    tip = "",
    active = false,
    pressed = false,
    bordered = false,
    flush = false,
    bg = null,
    hoverBg = null,
    color = null,
    activeBg = null,
    onClick,
    onMouseDown = null,
    activeColor = null,
    size = flush ? UI.icon + 2 * UI.inset : "md",
    quiet = false,
    disabled = false,
    open = false,
    edgeRight = false,
    confirmRequired = false,
    allow,
  }: {
    id: string;
    icon: string;
    tip?: string;
    /** Selected or navigated to: blue. */
    active?: boolean;
    /** A view option that is on, such as line wrap: a neutral fill. */
    pressed?: boolean;
    bordered?: boolean;
    flush?: boolean;
    bg?: Color | null;
    hoverBg?: Color | null;
    color?: Color | null;
    activeBg?: Color | null;
    onClick?: (ev: ClickEvent, cx: Context) => void;
    onMouseDown?: ((ev: MouseButtonEvent, cx: Context) => void) | null;
    activeColor?: Color | null;
    /** A number is only for the width of a `flush` button, which by default puts its icon on the inset. */
    size?: keyof typeof ICON_BTN_SIZES | number;
    /** Dimmed until hovered: only for the "Quiet icons" setting. */
    quiet?: boolean;
    disabled?: boolean;
    /** Its popup is open: the hover fill stays and the tooltip does not cover the popup. */
    open?: boolean;
    /** Last in a column: a button without a fill moves out by its padding, so its content ends on the column's edge. */
    edgeRight?: boolean;
    confirmRequired?: boolean;
    allow?: UiAllowFn<any>;
  }
): Element {
  const prim = mountPrimitive(id, createAction, {
    role: "button",
    label: tip || icon,
    enabled: !disabled,
    selected: Boolean(active || pressed),
    confirmRequired: Boolean(confirmRequired),
    allow,
    onClick: onClick ? (m: UiActionMeta) => onClick((m.ev ?? {}) as ClickEvent, (m.cx ?? {}) as Context) : null,
    onMouseDownLeft: onMouseDown
      ? (m: UiActionMeta) => onMouseDown((m.ev ?? {}) as MouseButtonEvent, (m.cx ?? {}) as Context)
      : null,
  });
  const box = typeof size === "number" ? size : ICON_BTN_SIZES[size].box;
  const glyph = typeof size === "number" ? UI.icon : ICON_BTN_SIZES[size].icon;
  const fg = disabled ? c.disabled : active ? activeColor || c.accentText : open || pressed ? c.fg : color || c.muted;
  const hovBg: Color = active ? activeBg || c.active : pressed ? mixHex(c.hover, c.fg, 0.1) : hoverBg || c.hover;
  const idleBg: Color = open
    ? hovBg
    : active
      ? activeBg || bg || c.selected
      : pressed
        ? mixHex(c.hover, c.fg, 0.04)
        : bg || (bordered ? c.btnBg : "#00000000");
  let el = div()
    .flex_none()
    .rounded(0)
    .bg(idleBg)
    .opacity(quiet && !active && !pressed && !open && !disabled ? 0.72 : 1)
    .flex()
    .items_center()
    .justify_center()
    .role("button")
    .accessibility_label(tip || icon)
    .when(!disabled, (x) =>
      x
        .cursor_pointer()
        .hover((sh) => sh.bg(hovBg).opacity(1))
        .on_mouse_down("left", (ev, cx) => {
          cx.stop_propagation();
          if (onMouseDown) prim.invoke("mouse_down_left", {}, { ev, cx, source: "user" });
        })
        .on_click((ev, cx) => {
          cx?.stop_propagation?.();
          if (onClick) prim.invoke("click", {}, { ev, cx, source: "user" });
        })
    )
    .child(svg(I(icon)).w(glyph).h(glyph).text_color(fg));
  if (id) el = el.id(id);
  el = flush ? el.w(box).h_full() : el.w(box).h(size === "tray" ? ICON_BTN_SIZES.tray.h : box);
  if (edgeRight) el = el.mr(-(box - glyph) / 2);
  if (tip && !open) el = el.tooltip(tip);
  if (disabled || !onClick) return el;
  return withFocusStop(el, id, (cx) => void prim.invoke("click", {}, { cx, source: "user" }));
}

/**
 * A text button. A secondary action that stands alone has the default tonal fill; `ghost` is for
 * Cancel beside a primary button and for navigation.
 */
export function zedBtn(
  c: ThemePalette,
  {
    id,
    label,
    icon = null,
    kbd = null,
    variant = "default",
    hoverBg = null,
    size = "sm",
    flush = false,
    minW = null,
    maxW = null,
    onClick,
    onMouseDown = null,
    tooltip = null,
    disabled = false,
    open = false,
    busy = false,
    edgeRight = false,
    confirmRequired,
    allow,
  }: {
    id: string;
    label?: string | null;
    icon?: string | null;
    kbd?: string | null;
    variant?: "default" | "primary" | "danger" | "dangerGhost" | "warn" | "ghost" | string;
    size?: "sm" | "xs" | string;
    flush?: boolean;
    minW?: number | null;
    /** For a button on a surface whose own hover fill is `c.hover`. */
    hoverBg?: Color | null;
    /** For a label of any length: the button shrinks and ends its label in an ellipsis. */
    maxW?: number | null;
    onClick?: (ev: ClickEvent, cx: Context) => void;
    onMouseDown?: ((ev: MouseButtonEvent, cx: Context) => void) | null;
    tooltip?: string | null;
    disabled?: boolean;
    /** Its popup is open: the hover fill stays and the tooltip does not cover the popup. */
    open?: boolean;
    /** Its action is running: not clickable, but it keeps its look and shows a spinner. */
    busy?: boolean;
    /** Last in a column: a button without a fill moves out by its padding, so its content ends on the column's edge. */
    edgeRight?: boolean;
    confirmRequired?: boolean;
    allow?: UiAllowFn<any>;
  }
): Element {
  const inactive = disabled || busy;
  const h = size === "xs" ? UI.btnSmH : UI.btnH;
  const px = flush ? 12 : size === "xs" ? 8 : 10;
  let bg: Color = c.raised;
  let fg: Color = c.fg;
  let hovBg: Color = c.hover;

  if (variant === "primary") {
    bg = c.solid;
    fg = c.solidFg;
    hovBg = c.solid;
  } else if (variant === "danger") {
    bg = c.error;
    fg = c.errorFg;
    hovBg = c.error;
  } else if (variant === "dangerGhost") {
    bg = c.errorSurface;
    fg = c.error;
    hovBg = mixHex(c.errorSurface, c.error, 0.06);
  } else if (variant === "warn") {
    bg = c.blockedSurface;
    fg = c.blocked;
    hovBg = mixHex(c.blockedSurface, c.blocked, 0.06);
  } else if (variant === "ghost") {
    bg = "#00000000";
    fg = c.muted;
    hovBg = c.hover;
  }

  if (hoverBg) hovBg = hoverBg;

  if (disabled && !busy) {
    // A primary keeps its bounds, in a fill that no enabled button has.
    bg = variant === "primary" ? c.chrome : "#00000000";
    fg = c.disabled;
  } else if (open) {
    bg = hovBg;
  }

  const prim = mountPrimitive(id, createAction, {
    role: "button",
    label: label || tooltip || icon || id || "",
    enabled: !inactive,
    confirmRequired: Boolean(confirmRequired ?? (variant === "danger" || variant === "dangerGhost")),
    allow,
    onClick: onClick ? (m: UiActionMeta) => onClick((m.ev ?? {}) as ClickEvent, (m.cx ?? {}) as Context) : null,
    onMouseDownLeft: onMouseDown
      ? (m: UiActionMeta) => onMouseDown((m.ev ?? {}) as MouseButtonEvent, (m.cx ?? {}) as Context)
      : null,
  });

  let el = h_flex().flex_none().px(px).rounded(0).bg(bg).gap(5).items_center().justify_center().role("button");
  const accLabel = label || tooltip || icon;
  if (accLabel) el = el.accessibility_label(accLabel);

  if (id) el = el.id(id);
  el = flush ? el.h_full() : el.h(h);
  if (edgeRight) el = el.mr(-px);
  if (minW != null) el = el.min_w(minW);
  if (maxW != null) el = el.flex_initial().min_w(0).max_w(maxW);
  if (tooltip && !open) el = el.tooltip(tooltip);

  if (!inactive) {
    el = el
      .cursor_pointer()
      .hover((sh) => (variant === "primary" || variant === "danger" ? sh.opacity(0.9) : sh.bg(hovBg)))
      .on_mouse_down("left", (ev, cx) => {
        cx.stop_propagation();
        if (onMouseDown) prim.invoke("mouse_down_left", {}, { ev, cx, source: "user" });
      })
      .on_click((ev, cx) => {
        cx?.stop_propagation?.();
        if (onClick) prim.invoke("click", {}, { ev, cx, source: "user" });
      });
  }

  const glyph = busy ? "spinner" : icon;
  if (glyph) {
    const dim = size === "xs" ? UI.iconSm : UI.icon;
    const glyphEl = svg(I(glyph)).w(dim).h(dim).flex_none().text_color(fg);
    el = el.child(busy ? glyphEl.spin(900) : glyphEl);
  }
  if (label != null && label !== "") {
    let lbl = div()
      .text_size(size === "xs" ? UI.fsSub : UI.fsControl)
      .text_color(fg)
      .child(label);
    lbl = variant === "primary" || variant === "danger" ? lbl.font_semibold() : lbl.font_medium();
    if (maxW != null) lbl = lbl.min_w(0).truncate();
    el = el.child(lbl);
  }
  if (kbd && !busy) {
    // 8px from the label with the row's own gap; muted wherever the fill leaves room for it.
    const plain = variant !== "primary" && variant !== "danger" && !disabled;
    el = el.child(
      div()
        .pl(3)
        .text_size(UI.fsMeta)
        .text_color(plain ? c.dim : fg)
        .child(kbd)
    );
  }
  if (inactive || !onClick) return el;
  return withFocusStop(el, id, (cx) => void prim.invoke("click", {}, { cx, source: "user" }), {
    color: variant === "primary" ? c.solidFg : variant === "danger" ? c.errorFg : null,
  });
}

export function zedRailRow(
  c: ThemePalette,
  {
    id = null,
    railW = 0,
    railColor = "#00000000",
    bg = "#00000000",
    hoverBg = null,
    borderBottomColor = null,
    borderTopColor = null,
    h = null,
    minH = null,
    px = 12,
    py = 0,
    col = false,
    gap = 0,
    onClick = null,
    onRightClick = null,
    onHover = null,
    confirmRequired = false,
    allow,
    tooltip = null,
    child = null,
    children = null,
  }: {
    id?: string | null;
    railW?: number;
    railColor?: Color;
    bg?: Color;
    hoverBg?: Color | null;
    borderBottomColor?: Color | null;
    borderTopColor?: Color | null;
    h?: number | null;
    minH?: number | null;
    px?: number;
    py?: number;
    col?: boolean;
    gap?: number;
    onClick?: ((ev: ClickEvent, cx: Context) => void) | null;
    onRightClick?: ((ev: MouseButtonEvent, cx: Context) => void) | null;
    onHover?: ((hovered: boolean, cx: Context) => void) | null;
    confirmRequired?: boolean;
    allow?: UiAllowFn<any>;
    tooltip?: string | null;
    child?: Element | string | null;
    children?: Element[] | null;
  }
): Element {
  let content = col
    ? v_flex().flex_1().min_w(0).px(px).py(py).gap(gap).justify_center()
    : h_flex().flex_1().min_w(0).px(px).py(py).gap(gap).items_center().justify_between();
  if (child) content = content.child(child);
  if (Array.isArray(children) && children.length > 0) content = content.children(children);

  let row = div().w_full().flex().flex_row().items_stretch().bg(bg);
  if (id) row = row.id(id);
  if (h != null) row = row.h(h);
  if (minH != null) row = row.min_h(minH);
  if (borderTopColor) row = row.border_t(1);
  if (borderBottomColor) row = row.border_b(1);
  const edgeBorderColor = borderTopColor || borderBottomColor;
  if (edgeBorderColor) row = row.border_color(edgeBorderColor);

  if (onClick || onHover || onRightClick) {
    row = row.cursor_pointer();
    if (hoverBg) row = row.hover((sh) => sh.bg(hoverBg));
  }
  if (tooltip && id) row = row.tooltip(tooltip);
  const prim =
    id || onHover
      ? mountPrimitive(id, createAction, {
          role: "row",
          label: tooltip || undefined,
          confirmRequired: Boolean(confirmRequired),
          allow,
          onClick: onClick ? (m: UiActionMeta) => onClick((m.ev ?? {}) as ClickEvent, (m.cx ?? {}) as Context) : null,
          onRightClick: onRightClick
            ? (m: UiActionMeta) => onRightClick((m.ev ?? {}) as MouseButtonEvent, (m.cx ?? {}) as Context)
            : null,
          onHover: onHover ? (hov: boolean, m: UiActionMeta) => onHover(hov, (m.cx ?? {}) as Context) : null,
        })
      : null;
  if (onHover && prim) {
    row = row.on_hover((hov, cx) => prim.invoke("hover", { value: Boolean(hov) }, { cx, source: "user" }));
  }
  if (onClick && id && prim) {
    row = row
      .on_click((ev, cx) => prim.invoke("click", {}, { ev, cx, source: "user" }))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation());
  }
  if (onRightClick && id && prim) {
    row = row.on_mouse_down("right", (e, c2) => {
      c2?.stop_propagation?.();
      prim.invoke("right_click", {}, { ev: e, cx: c2, source: "user" });
    });
  }

  if (railW > 0) row = row.child(div().w(railW).flex_none().self_stretch().bg(railColor));

  row = row.child(content);
  if (!onClick || !id || !prim) return row;
  return withFocusStop(row, id, (cx) => void prim.invoke("click", {}, { cx, source: "user" }));
}

/** The active row of a picker or a result list: the one Enter acts on. */
export function activeRowLook(c: ThemePalette, el: Element): Element {
  return el.bg(c.selected);
}

/**
 * One row of a menu or picker. `cursor` is where the arrow keys are, `current` is the
 * value in use (check on the right). `icon` is an icon name or a ready element of 14px.
 */
export function zedMenuRow(
  c: ThemePalette,
  {
    id,
    label,
    fullLabel = label,
    icon = null,
    iconColor = null,
    trailing = null,
    cursor = false,
    command = false,
    current = false,
    chosen = false,
    selectable = false,
    disabled = false,
    readOnly = false,
    danger = false,
    tooltip = null,
    role = "row",
    confirmRequired = false,
    meta,
    allow,
    onClick = null,
    onRightClick = null,
    onHover = null,
  }: {
    id: string;
    label: string;
    /** The accessible name, when `label` leaves out a word its menu already says. */
    fullLabel?: string;
    icon?: string | Element | null;
    iconColor?: Color | null;
    /** Shortcut, count or note at 11px, or a ready element. */
    trailing?: string | number | Element | null;
    /** The row Enter acts on: a blue fill. The pointer leaves a grey one. */
    cursor?: boolean;
    /** The menu holds actions, not choices: its cursor is the grey fill too. */
    command?: boolean;
    current?: boolean;
    /** The choice of a list that stays open, where it is also the active row: it looks like `cursor`. */
    chosen?: boolean;
    /** The menu has a current value: every row keeps the check's place, so trailing text shares one edge. */
    selectable?: boolean;
    disabled?: boolean;
    /** States a fact and takes no press, unlike an option that is off (`disabled`). */
    readOnly?: boolean;
    danger?: boolean;
    tooltip?: string | null;
    role?: QaNodeRole;
    confirmRequired?: boolean;
    meta?: Record<string, unknown>;
    allow?: UiAllowFn<any>;
    onClick?: ((ev: ClickEvent, cx: Context) => void) | null;
    onRightClick?: ((ev: MouseButtonEvent, cx: Context) => void) | null;
    onHover?: ((hovered: boolean, cx: Context) => void) | null;
  }
): Element {
  const inert = disabled || readOnly;
  const active = chosen || (cursor && !command && !inert);
  const fg = disabled ? c.disabled : readOnly ? c.muted : danger ? c.error : c.fg;
  let row = h_flex()
    .w_full()
    .min_w(0)
    .flex_none()
    .h(UI.listRowH)
    .px(UI.inset)
    .gap(8)
    .items_center()
    .bg(cursor && command && !inert ? c.hover : "#00000000")
    .role("menu_item")
    .aria_selected(current || chosen)
    .accessibility_label(fullLabel);
  if (!inert) row = row.hover((sh) => sh.bg(active ? c.selected : c.hover));
  if (active) row = activeRowLook(c, row);
  if (tooltip) row = row.tooltip(tooltip);
  if (typeof icon === "string") {
    const color = disabled ? c.disabled : iconColor || (danger ? c.error : c.muted);
    row = row.child(svg(I(icon)).size(UI.icon).flex_none().text_color(color));
  } else if (icon) row = row.child(icon);
  row = row.child(flexTruncateText(label, { size: UI.fsControl, color: fg }));
  const check = current ? svg(I("check")).size(UI.iconSm).flex_none().text_color(c.accentText) : null;
  const slot = check ?? (selectable ? div().w(UI.iconSm).flex_none() : null);
  const isText = typeof trailing === "string" || typeof trailing === "number";
  const end = !isText ? trailing : trailing === "" ? null : zedKbd(c, String(trailing), disabled ? c.disabled : c.dim);
  // In a menu with a current value the check has the right edge; in others the row's own buttons do.
  for (const el of isText || selectable ? [end, slot] : [slot, end]) if (el) row = row.child(el);
  return zedInteractive(row, {
    id,
    role,
    label: fullLabel,
    enabled: !inert,
    selected: current || chosen,
    confirmRequired,
    stopProp: true,
    meta,
    allow,
    onClick,
    onRightClick,
    onHover,
  });
}

/** The row list of a menu, with its space above and below. Scrolling is the caller's. */
export function zedMenuList(rows: Array<Element | null | undefined | false>): Element {
  return v_flex()
    .w_full()
    .flex_none()
    .py(UI.menuPadY)
    .children(rows.filter((r): r is Element => Boolean(r)));
}

export function zedMenuSep(c: ThemePalette): Element {
  return div().w_full().flex_none().my(2).border_t(1).border_color(c.ruleOnPopover);
}

/** Vertical divider between groups in a bar. Inside a tonal field it needs `c.borderStrong` to show. */
export function zedVRule(c: ThemePalette, { mx = 4, color = c.border }: { mx?: number; color?: Color } = {}): Element {
  return div().h(16).flex_none().mx(mx).border_l(1).border_color(color);
}

/** Next index for Up, Down, Home and End in a list that wraps, or null for any other key. */
export function listCursorIndex(key: string, current: number, count: number): number | null {
  if (count <= 0) return null;
  if (key === "home") return 0;
  if (key === "end") return count - 1;
  const dir = key === "down" || key === "arrowdown" ? 1 : key === "up" || key === "arrowup" ? -1 : 0;
  if (!dir) return null;
  if (current < 0 || current >= count) return dir > 0 ? 0 : count - 1;
  return (current + dir + count) % count;
}

export function zedInputField(
  c: ThemePalette,
  input: InputState,
  cx: KeepCx | Context | null = null,
  {
    id = null,
    label = null,
    placeholder = null,
    quiet = false,
    onChrome = false,
    invalid = false,
    focused = null,
    enabled = true,
    textSize = UI.fsControl,
    textColor = null,
    fontFamily = null,
    w = null,
    h = null,
    hFull = false,
    px = null,
    flex = false,
  }: {
    id?: string | null;
    label?: string | null;
    placeholder?: string | null;
    quiet?: boolean;
    /** The field sits on `chrome`, where the usual fill would not show. */
    onChrome?: boolean;
    invalid?: boolean;
    focused?: boolean | null;
    enabled?: boolean;
    textSize?: number;
    textColor?: Color | null;
    fontFamily?: string | null;
    w?: number | null;
    h?: number | null;
    hFull?: boolean;
    px?: number | null;
    flex?: boolean;
  } = {}
): Element {
  const isFocused = focused ?? isInputFocused(input, cx);
  let text = Input.new(input)
    .size_full()
    .text_size(textSize)
    .text_color(textColor || c.fg);
  if (fontFamily) text = text.font_family(fontFamily);
  if (px != null) text = text.px(px);
  let el = div()
    .relative()
    .rounded(0)
    .bg(fieldFill(c, isFocused, invalid, quiet, onChrome))
    .child(text);
  if (isFocused && enabled) el = el.child(focusLine(c, invalid));
  if (id) el = el.id(id);
  if (flex) el = el.flex_1().min_w(0);
  if (w != null) el = el.w(w);
  if (hFull) el = el.h_full();
  else if (h != null) el = el.h(h);
  if (id) registerTextFieldPrimitive(id, input, { cx, label, placeholder, focused: isFocused, enabled });
  if (enabled) focusStop(id, null, input);
  return el;
}

export function zedInputBar(
  c: ThemePalette,
  {
    id = null,
    label = null,
    placeholder = null,
    input,
    cx = null,
    h = UI.inputH,
    flush = false,
    px = null,
    gap = null,
    flex = false,
    minW = null,
    maxW = null,
    textSize = UI.fsControl,
    quiet = false,
    onChrome = false,
    hoverBg = null,
    invalid = false,
    focused = null,
    leading = null,
    placeholderIcon = null,
    placeholderIconSize = UI.icon,
    trailing = null,
    inputPadX = null,
    inputPadR = null,
    onKeyDown = null,
  }: {
    id?: string | null;
    label?: string | null;
    placeholder?: string | null;
    input: InputState;
    cx?: KeepCx | Context | null;
    h?: number;
    flush?: boolean;
    px?: number | null;
    gap?: number | null;
    flex?: boolean;
    minW?: number | null;
    maxW?: number | null;
    textSize?: number;
    quiet?: boolean;
    /** The field sits on `chrome`, where the usual fill would not show. */
    onChrome?: boolean;
    hoverBg?: Color | null;
    invalid?: boolean;
    focused?: boolean | null;
    leading?: Element | null;
    /** The field's own icon, before the text. Pressing it focuses the field. */
    placeholderIcon?: string | null;
    placeholderIconSize?: number;
    trailing?: Element | Array<Element | null | undefined | false> | null;
    inputPadX?: number | null;
    inputPadR?: number | null;
    onKeyDown?: ((ev: KeyEvent, cx: Context) => void) | null;
  }
): Element {
  const isFocused = focused ?? isInputFocused(input, cx);
  const padX = px ?? (flush ? 0 : 8);
  const itemGap = gap ?? (flush ? 0 : 6);
  const bg = fieldFill(c, isFocused, invalid, quiet, onChrome);
  let wrap = h_flex()
    .when(flex, (x) => x.flex_1().min_w(0))
    .when(!flex, (x) => x.flex_none().w_full())
    .h(h)
    .rounded(0)
    .px(padX)
    .gap(itemGap)
    .bg(bg)
    .when(Boolean(hoverBg && !isFocused && !invalid), (x) => x.hover((sh) => sh.bg(hoverBg!)))
    .items_center();
  if (id) wrap = wrap.id(id);
  if (minW != null) wrap = wrap.min_w(minW);
  if (maxW != null) wrap = wrap.max_w(maxW);
  const textPrim =
    id && input
      ? registerTextFieldPrimitive(id, input, { cx, label, placeholder, focused: isFocused, onKeyDown })
      : null;
  if (onKeyDown) {
    wrap = wrap.on_key_down((ev, c2) =>
      textPrim
        ? textPrim.invoke("key", { key: String((ev as any)?.key ?? "") }, { ev, cx: c2, source: "user" })
        : onKeyDown(ev, c2)
    );
  }
  if (input) focusStop(id, null, input);

  const lead = placeholderIcon
    ? h_flex()
        .flex_none()
        .h_full()
        .items_center()
        .cursor_text()
        .when(flush, (x) => x.pl(inputPadX ?? 8).pr(6))
        .on_mouse_down("left", (_e, c2) => {
          // A focusable ancestor would take the focus back as the press bubbles.
          c2.stop_propagation();
          input.focus();
        })
        .child(svg(I(placeholderIcon)).size(placeholderIconSize).flex_none().text_color(c.dim))
    : leading;
  if (lead) wrap = wrap.child(lead);

  let inpEl = Input.new(input).flex_1().min_w(0).text_size(textSize).text_color(c.fg);
  if (flush && lead) inpEl = inpEl.pr(6);
  else if (inputPadX != null || flush) inpEl = inpEl.px(inputPadX ?? 8);
  if (inputPadR != null) inpEl = inpEl.pr(inputPadR);
  wrap = wrap.child(inpEl);

  const trailList = Array.isArray(trailing) ? trailing : trailing ? [trailing] : [];
  for (const item of trailList) {
    if (item) wrap = wrap.child(item);
  }
  return isFocused ? wrap.child(focusLine(c, invalid)) : wrap;
}

/**
 * The search or filter field of a list. It fills its bar, and `trailing` controls are flush with its right
 * edge. "compact" has smaller text. `onClear` adds a clear button while there is text.
 */
export function zedSearchBar(
  c: ThemePalette,
  {
    id,
    input,
    cx = null,
    size = "bar",
    h = UI.inputH,
    px = UI.inset,
    onChrome = false,
    label = null,
    placeholder = null,
    icon = "search",
    flex = false,
    minW = null,
    maxW = null,
    invalid = false,
    focused = null,
    trailing = null,
    onClear = null,
    onKeyDown = null,
  }: {
    id: string;
    input: InputState;
    cx?: KeepCx | Context | null;
    size?: "bar" | "compact";
    /** `UI.modalBarH` in a dialog. */
    h?: number;
    /** Space before the icon, when the field does not share its left edge with the list below. */
    px?: number;
    /** The field sits on `chrome`, where the usual fill would not show. */
    onChrome?: boolean;
    label?: string | null;
    placeholder?: string | null;
    icon?: string;
    flex?: boolean;
    minW?: number | null;
    maxW?: number | null;
    invalid?: boolean;
    focused?: boolean | null;
    trailing?: Element | Array<Element | null | undefined | false> | null;
    onClear?: ((cx: Context) => void) | null;
    onKeyDown?: ((ev: KeyEvent, cx: Context) => void) | null;
  }
): Element {
  const compact = size === "compact";
  const clear = onClear && input.value() ? onClear : null;
  // Built after the field so that Tab reaches the field first.
  const bar = zedInputBar(c, {
    id,
    input,
    cx,
    label,
    placeholder,
    h,
    // Flush: 6px after the icon, and the field insets its text by 2px, so the text starts where the
    // labels of a list below do.
    flush: true,
    inputPadX: px,
    flex,
    minW,
    maxW,
    textSize: compact ? UI.fsSub : UI.fsControl,
    invalid,
    focused,
    onChrome,
    placeholderIcon: icon,
    placeholderIconSize: compact ? UI.iconSm : UI.icon,
    trailing,
    onKeyDown,
  });
  if (!clear) return bar;
  return bar.child(
    zedIconBtn(c, {
      id: `${id}-clear`,
      icon: "x",
      flush: true,
      size: h,
      tip: t("common.clearSearch"),
      onClick: (_ev, c2) => clear(c2),
    })
  );
}

/** The Hangul fallback font sits 1px lower in its line than the Latin text beside it. */
export function raiseHangul(el: Element, text: string): Element {
  return /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/.test(text) ? el.relative().top(-1) : el;
}

export function zedPill(
  c: ThemePalette,
  {
    id = null,
    label,
    tone = "neutral",
    surface = "tinted",
    size = "sm",
    maxW = null,
    fontWeight = "medium",
    dot = false,
    pulseDot = false,
    icon = null,
    iconColor = null,
    spin = false,
    onClick = null,
    disabled = false,
    allow,
    tooltip = null,
  }: {
    id?: string | null;
    label: string;
    tone?: "neutral" | "done" | "working" | "blocked" | "indigo" | "error" | "accent" | "violet" | string;
    surface?: "tinted" | "raised";
    size?: "sm" | "xs";
    maxW?: number | null;
    fontWeight?: "medium" | "semibold";
    dot?: boolean;
    pulseDot?: boolean;
    icon?: string | null;
    /** Defaults to the tone's text color. */
    iconColor?: Color | null;
    spin?: boolean;
    onClick?: ((ev: ClickEvent, cx: Context) => void) | null;
    disabled?: boolean;
    allow?: UiAllowFn<any>;
    tooltip?: string | null;
  }
): Element {
  const tones: Record<string, { bg: Color; fg: Color }> = {
    neutral: { bg: c.raised, fg: c.muted },
    done: { bg: c.doneSurface, fg: c.done },
    working: { bg: c.workingSurface, fg: c.working },
    blocked: { bg: c.blockedSurface, fg: c.blocked },
    indigo: { bg: c.indigoSurface, fg: c.indigo },
    error: { bg: c.errorSurface, fg: c.error },
    accent: { bg: c.accentSurface, fg: c.accentText || c.accent },
    violet: { bg: c.violetSurface, fg: c.violet },
  };
  const toneStyle = tones[tone] || tones.neutral;
  const pillBg = surface === "raised" ? c.raised : toneStyle.bg;
  const isXs = size === "xs";
  const h = isXs ? 18 : 22;
  const px = isXs ? 5 : 7;
  const gap = isXs ? 3 : 4;
  const iconDim = isXs ? UI.iconXs : UI.iconSm;
  const fs = isXs ? UI.fsMeta : UI.fsSub;

  let el = h_flex().flex_none().h(h).px(px).rounded(2).bg(pillBg).items_center().gap(gap).line_height(UI.metaLine);
  if (id) el = el.id(id);
  if (tooltip && id) el = el.tooltip(tooltip);
  if (onClick && id) {
    const prim = mountPrimitive(id, createAction, {
      role: "pill",
      label,
      enabled: !disabled,
      allow,
      onClick: (m: UiActionMeta) => onClick((m.ev ?? {}) as ClickEvent, (m.cx ?? {}) as Context),
    });
    el = el.role("button").accessibility_label(label);
    if (!disabled) {
      el = el
        .cursor_pointer()
        .hover((sh) => sh.opacity(0.88))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((ev, cx) => {
          cx?.stop_propagation?.();
          prim.invoke("click", {}, { ev, cx, source: "user" });
        });
      el = withFocusStop(el, id, (cx) => void prim.invoke("click", {}, { cx, source: "user" }));
    }
  }
  if (dot) {
    let dotEl = div().w(5).h(5).rounded_full().bg(toneStyle.fg);
    if (pulseDot) dotEl = dotEl.loop("opacity", { from: 0.4, to: 1, period: 1150 });
    el = el.child(dotEl);
  }
  if (icon) {
    let iconEl = svg(I(icon))
      .w(iconDim)
      .h(iconDim)
      .flex_none()
      .text_color(iconColor || toneStyle.fg);
    if (spin) iconEl = iconEl.spin(900);
    el = el.child(iconEl);
  }
  if (maxW != null) {
    const cut = flexTruncateText(label, { size: fs, color: toneStyle.fg, weight: fontWeight, flex: false, maxW });
    return el.child(raiseHangul(cut, label));
  }
  const textEl = raiseHangul(div().text_size(fs).text_color(toneStyle.fg).child(label), label);
  return el.child(fontWeight === "semibold" ? textEl.font_semibold() : textEl.font_medium());
}

export type AttentionKind = "pending_approval" | "awaiting_input" | "failed" | "plan_ready";

/** Icon, tone and text keys of each state that waits for the user. */
export const ATTENTION_PILL: Record<
  AttentionKind,
  { icon: string; tone: "blocked" | "indigo" | "error" | "violet"; label: string; short: string }
> = {
  pending_approval: {
    icon: ACTION_ICON.needsApproval,
    tone: "blocked",
    label: "badge.pendingApproval",
    short: "badge.shortApprove",
  },
  awaiting_input: {
    icon: ACTION_ICON.needsInput,
    tone: "indigo",
    label: "badge.awaitingInput",
    short: "badge.shortInput",
  },
  failed: { icon: "x", tone: "error", label: "badge.failed", short: "badge.shortFail" },
  plan_ready: { icon: ACTION_ICON.planReady, tone: "violet", label: "badge.planReady", short: "badge.shortPlan" },
};

/** The pill of a thread that waits for the user, the same wherever threads are listed. */
export function attentionPill(
  c: ThemePalette,
  kind: AttentionKind,
  {
    id = null,
    short = false,
    suffix = null,
    maxW = null,
  }: {
    id?: string | null;
    short?: boolean;
    /** How long it has waited, after a middle dot. */
    suffix?: string | null;
    maxW?: number | null;
  } = {}
): Element {
  const def = ATTENTION_PILL[kind];
  const label = t(short ? def.short : def.label);
  return zedPill(c, {
    id,
    label: suffix ? `${label} · ${suffix}` : label,
    icon: def.icon,
    tone: def.tone,
    size: "xs",
    fontWeight: "semibold",
    maxW,
  });
}

/** One line over a view that says what is wrong. Its `action` buttons are flush. */
export function zedNotice(
  c: ThemePalette,
  {
    id = null,
    tone = "blocked",
    text,
    action = null,
  }: { id?: string | null; tone?: "blocked" | "error"; text: string; action?: BarItems }
): Element {
  let el = h_flex()
    .flex_none()
    .w_full()
    .min_w(0)
    .h(UI.dlgHeadH)
    .pl(UI.inset)
    .pr(action ? 0 : UI.inset)
    .gap(8)
    .items_center()
    .bg(tone === "error" ? c.errorSurface : c.blockedSurface)
    .child(svg(I("alert-circle")).size(UI.icon).flex_none().text_color(c[tone]))
    .child(flexTruncateText(text, { size: UI.fsSub, weight: "medium", color: c[tone] }));
  if (id) el = el.id(id).tooltip(text);
  return action ? el.child(barEnd(action)) : el;
}

function folderLeaf(folder: string | null | undefined): string {
  const parts = String(folder || "")
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean);
  return parts[parts.length - 1] || String(folder || "");
}

/**
 * The machine of a sub-agent on a peer's thread when this app cannot tell which machine it is. It is
 * never a machine name, so a request sent to it fails instead of reaching another machine.
 */
export const UNRESOLVED_MACHINE = "?";

/** Format a host machine identity consistently without using "Local" (reserved for Git checkout mode). */
export function formatHostLabel(
  machine: string | null | undefined,
  { atPrefix = true, namedLocal = false }: { atPrefix?: boolean; namedLocal?: boolean } = {}
): string {
  const raw = typeof machine === "string" ? machine.trim() : "";
  if (!raw || raw === "local") {
    const thisComp = t("common.thisComputer");
    if (namedLocal) {
      const localHost = frameShared("keep.localHostLabel") as string | null;
      if (localHost && localHost !== thisComp) {
        return `${thisComp} (${localHost})`;
      }
    }
    return thisComp;
  }
  if (raw === UNRESOLVED_MACHINE) return t("common.unresolvedMachine");
  return atPrefix ? `@${raw}` : raw;
}

/** The hostname behind "This computer", for tooltips. Null for another machine or an unknown name. */
export function localHostTooltip(machine?: string | null): string | null {
  const raw = typeof machine === "string" ? machine.trim() : "";
  if (raw && raw !== "local") return null;
  return (frameShared("keep.localHostLabel") as string | null) || null;
}

/**
 * Tone of a machine's connection, as a `zedPill` tone and a `ThemePalette` key. Takes
 * `getMachineHealth()` or a bare state string.
 */
export function machineTone(
  health: { state?: string | null; online?: boolean } | string | null | undefined
): "done" | "working" | "blocked" | "error" {
  const state = typeof health === "string" ? health : (health?.state ?? (health?.online ? "connected" : "offline"));
  switch (state) {
    case "connected":
    case "online":
      return "done";
    case "connecting":
    case "starting":
    case "reconnecting":
      return "working";
    case "not_installed":
    case "mismatch":
    case "incompatible":
      return "error";
    default:
      return "blocked";
  }
}

export function machineIcon(machine: string | null | undefined): "monitor" | "server" {
  return !machine || machine === "local" ? "monitor" : "server";
}

/** Color of an agent's own state, for the dot of a thread or sub-agent tab. */
/**
 * What an agent is doing, as one small glyph: the sidebar's marks for a place without a label. A
 * finished turn is green and filled only until it has been seen (`unread`), as in `renderCompletion`.
 */
export function activityGlyph(
  c: ThemePalette,
  status: string | null | undefined,
  { unread = false, id = null }: { unread?: boolean; id?: string | null } = {}
): Element {
  const box = h_flex().size(UI.iconXs).flex_none().items_center().justify_center();
  const el = id ? box.id(id) : box;
  const glyph = (icon: string, color: Color): Element => svg(I(icon)).size(UI.iconXs).flex_none().text_color(color);
  if (status && Object.hasOwn(ATTENTION_PILL, status)) {
    const look = ATTENTION_PILL[status as AttentionKind];
    return el.child(glyph(look.icon, c[look.tone]));
  }
  switch (status) {
    case "working":
    case "awaiting_children":
      return el.child(glyph("spinner", c.working).spin(900));
    case "completed":
      return el.child(unread ? glyph("circle-check-filled", c.done) : glyph("check", c.dim));
    case "sleeping":
      return el.child(glyph(ACTION_ICON.sleep, c.dim));
    default:
      return el.child(div().size(6).rounded_full().bg(c.dim));
  }
}

/** Text for a machine switch check, by its code. An unknown code keeps the server's English text. */
export function handoffIssueText(
  issue: { code: string; title: string; detail?: string | null },
  targetMachine: string
): { title: string; hint: string } {
  const key = `handoff.issue.${issue.code}`;
  const target = formatHostLabel(targetMachine);
  const title = t(key, { target });
  if (title === key) return { title: issue.title, hint: issue.detail || "" };
  return { title, hint: t(`${key}.hint`, { target }) };
}

/** Format a binding label, adding the checkout folder leaf when multiple bindings share one host. */
export function formatBindingLabel(
  binding: { machine?: string | null; folder?: string | null } | null | undefined,
  allBindings: Array<{ machine?: string | null; folder?: string | null }> = [],
  { atPrefix = true }: { atPrefix?: boolean } = {}
): string {
  const host = formatHostLabel(binding?.machine ?? null, { atPrefix });
  const targetM = binding?.machine || null;
  const sameHostCount = (allBindings || []).filter((b) => (b?.machine || null) === targetM).length;
  if (sameHostCount > 1 && binding?.folder) {
    return `${host} · ${folderLeaf(binding.folder)}`;
  }
  return host;
}

/** Format compact project binding summary badge ("N hosts" or "N checkouts"). */
export function formatBindingCountLabel(hostCount: number, bindingCount: number): string {
  if (hostCount > 1) return t("newThread.hostsCount", { n: hostCount });
  if (bindingCount > 1) return t("project.checkoutsCount", { n: bindingCount });
  return "";
}

/** Render a Carbon 2px host pill with online/offline status styling. */
export function renderHostPill(
  c: ThemePalette,
  {
    id = null,
    machine = null,
    label = null,
    online = true,
    health = null,
    size = "xs",
    maxW = 128,
    onClick = null,
    tooltip = null,
  }: {
    id?: string | null;
    machine?: string | null;
    label?: string | null;
    online?: boolean;
    /** Result of `getMachineHealth()`; picks the tone of a machine that is not online. */
    health?: { state?: string | null; online?: boolean } | null;
    size?: "sm" | "xs";
    maxW?: number | null;
    onClick?: ((ev: ClickEvent, cx: Context) => void) | null;
    tooltip?: string | null;
  } = {}
): Element {
  const text = label || formatHostLabel(machine ?? null);
  const up = health ? health.online !== false : online;
  return zedPill(c, {
    id,
    label: text,
    tone: up ? "neutral" : machineTone(health ?? "offline"),
    surface: up ? "raised" : "tinted",
    size,
    maxW,
    dot: !up,
    onClick,
    tooltip: tooltip ?? localHostTooltip(machine),
  });
}

export function zedKbd(c: ThemePalette, text: string, color: Color = c.dim): Element {
  const el = div().flex_none().text_size(UI.fsMeta).line_height(UI.metaLine).text_color(color).child(text);
  return raiseHangul(el, text);
}

/**
 * Head of a list section: label and its count left, actions right. With `onToggle` the whole head
 * folds the section and a chevron leads the label; wrap the rows in `zedDisclosureBody`.
 */
export function zedSectionHead(
  c: ThemePalette,
  {
    id = null,
    label,
    count = null,
    trailing = null,
    strong = false,
    asRow = false,
    inMenu = false,
    spaced = false,
    expanded = true,
    lead = null,
    onToggle = null,
    bg = null,
    tooltip = null,
    meta,
  }: {
    /** Required with `onToggle`. */
    id?: string | null;
    label: string;
    count?: string | number | null;
    trailing?: Element | null;
    /** Heads a group of labels and values, which would outweigh a quiet head. It shares their left edge, and
     *  its chevron stands at the end, over their actions. */
    strong?: boolean;
    /** Folds a part of a card, among its rows: the label has their weight. */
    asRow?: boolean;
    /** Heads a group of menu rows, in a small label that does not compete with them. */
    inMenu?: boolean;
    /** Every group after the first: `UI.groupGap` above, as part of the head. */
    spaced?: boolean;
    expanded?: boolean;
    /** Puts the head on the columns of a project head: from `x` a small chevron, `icon`, then the label. */
    lead?: { x: number; icon: string } | null;
    onToggle?: ((cx: Context) => void) | null;
    bg?: Color | null;
    tooltip?: string | null;
    meta?: Record<string, unknown>;
  }
): Element {
  const folds = Boolean(onToggle && id);
  let el = h_flex()
    .flex_none()
    .w_full()
    .min_w(0)
    .h(UI.sectionHeadH + (spaced ? UI.groupGap : 0))
    .pt(spaced ? UI.groupGap : 0)
    .px(UI.inset)
    .gap(folds ? 8 : 6)
    .items_center();
  if (folds && lead) el = el.pl(lead.x).gap(6);
  if (bg) el = el.bg(bg);
  if (tooltip && id) el = el.tooltip(tooltip);
  const chevron = (size: number): Element =>
    svg(I(expanded ? "chevron-down" : "chevron-right"))
      .size(size)
      .flex_none()
      .text_color(c.dim);
  if (folds) {
    el = el.hover((sh) => sh.bg(c.hover));
    if (!strong) {
      el = el.child(
        lead
          ? h_flex()
              .flex_none()
              .gap(2)
              .items_center()
              .child(chevron(UI.iconXs))
              .child(svg(I(lead.icon)).size(UI.icon).flex_none().text_color(c.dim))
          : // As wide as a row's icon, so the label starts where the row names do.
            h_flex().w(UI.icon).flex_none().justify_center().child(chevron(UI.iconSm))
      );
    }
  }
  let title = h_flex()
    .flex_1()
    .min_w(0)
    .gap(6)
    .items_center()
    .child(
      flexTruncateText(label, {
        size: strong ? UI.fsControl : inMenu ? UI.fsMeta : UI.fsSub,
        color: strong ? c.fg : inMenu ? c.dim : c.muted,
        weight: asRow ? null : inMenu ? "medium" : "semibold",
        flex: false,
      })
    );
  if (count != null && count !== "") {
    title = title.child(div().flex_none().text_size(UI.fsMeta).text_color(c.dim).child(String(count)));
  }
  el = el.child(title);
  if (trailing) el = el.child(trailing);
  if (folds && strong) el = el.child(h_flex().w(UI.icon).flex_none().justify_center().child(chevron(UI.iconSm)));
  if (!folds) return id ? el.id(id) : el;
  return zedDisclosureHeader(el, {
    id: id!,
    label,
    expanded,
    meta: { expanded, ...meta },
    onToggle: onToggle!,
  });
}

/** What a list shows when it has no rows: centered in the space left, title, hint, one action. */
export function zedEmpty(
  c: ThemePalette,
  {
    id = null,
    title,
    hint = null,
    action = null,
  }: { id?: string | null; title: string; hint?: string | null; action?: Element | null }
): Element {
  let el = v_flex()
    .flex_1()
    .w_full()
    .min_h(0)
    .p(24)
    .gap(4)
    .items_center()
    .justify_center()
    .text_center()
    .child(div().text_size(UI.fsControl).font_medium().text_color(c.fg).child(title));
  if (id) el = el.id(id);
  if (hint) el = el.child(div().text_size(UI.fsSub).text_color(c.muted).child(hint));
  if (action) el = el.child(div().flex_none().pt(8).child(action));
  return el;
}

/**
 * A tile that turns a setting on. One choice of several: the chosen one has the `selected` fill, and
 * its title and check are `accentText`.
 */
export function zedTile(
  c: ThemePalette,
  el: Element,
  { on, ...spec }: Omit<ZedInteractiveSpec, "selected" | "checked"> & { on: boolean }
): Element {
  return zedInteractive(
    el.bg(on ? c.selected : c.popover).when(!on && spec.enabled !== false, (x) => x.hover((sh) => sh.bg(c.hover))),
    { ...spec, selected: on }
  );
}

/**
 * A 14px checkbox. Without `onToggle` it only draws the state, for a row that takes the click.
 */
export function zedCheckbox(
  c: ThemePalette,
  {
    id = null,
    checked,
    mixed = false,
    label = null,
    disabled = false,
    confirmRequired = false,
    allow,
    onToggle = null,
  }: {
    id?: string | null;
    checked: boolean;
    /** Some of the items it stands for are checked. */
    mixed?: boolean;
    label?: string | null;
    disabled?: boolean;
    confirmRequired?: boolean;
    allow?: UiAllowFn<any>;
    onToggle?: ((next: boolean, cx: Context) => void) | null;
  }
): Element {
  const filled = checked || mixed;
  let el = div()
    .size(14)
    .flex_none()
    .flex()
    .items_center()
    .justify_center()
    .rounded(0)
    .border_1()
    .border_color(disabled ? c.disabled : filled ? c.accent : c.dim)
    .bg(filled && !disabled ? c.accent : "#00000000");
  if (filled)
    el = el.child(
      svg(I(mixed ? "minimize" : "check"))
        .size(12)
        .flex_none()
        .text_color(disabled ? c.disabled : c.accentFg)
    );
  if (id) el = el.id(id);
  if (!onToggle || !id) return el;
  const prim = mountPrimitive(id, createToggle, {
    label,
    checked,
    enabled: !disabled,
    confirmRequired,
    allow,
    onToggle: (next: boolean, m: UiActionMeta) => onToggle(next, (m.cx ?? {}) as Context),
  });
  el = el.role("check_box").aria_selected(checked);
  if (label) el = el.accessibility_label(label).tooltip(label);
  if (disabled) return el;
  el = el
    .cursor_pointer()
    .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
    .on_click((ev, cx) => {
      cx?.stop_propagation?.();
      prim.invoke("toggle", {}, { ev, cx, source: "user" });
    });
  return withFocusStop(el, id, (cx) => void prim.invoke("toggle", {}, { cx, source: "user" }), { outside: true });
}

export function zedDlgHead(
  c: ThemePalette,
  {
    icon = null,
    iconColor = null,
    title,
    titleAccessory = null,
    rightEl = null,
    onClose = null,
    closeId = "dlg-close",
    h = UI.modalBarH,
  }: {
    icon?: string | null;
    iconColor?: Color | null;
    title: string;
    titleAccessory?: Element | null;
    rightEl?: BarItems;
    onClose?: ((ev: ClickEvent, cx: Context) => void) | null;
    closeId?: string;
    /** A popup passes the smaller `UI.dlgHeadH`. */
    h?: number;
  }
): Element {
  return h_flex()
    .flex_none()
    .w_full()
    .min_w(0)
    .h(h)
    .pl(12)
    .pr(0)
    .items_stretch()
    .justify_between()
    .gap(6)
    .child(
      h_flex()
        .flex_1()
        .min_w(0)
        .overflow_hidden()
        .gap(8)
        .items_center()
        .when(Boolean(icon), (el) =>
          el.child(
            svg(I(icon!))
              .w(UI.icon)
              .h(UI.icon)
              .flex_none()
              .text_color(iconColor || c.muted)
          )
        )
        .child(
          flexTruncateText(title || "", {
            size: UI.fsBody,
            color: c.fg,
            fontWeight: "semibold",
            flex: titleAccessory == null,
          })
        )
        .when(titleAccessory != null, (el) => el.child(titleAccessory!.flex_none()))
    )
    .child(
      h_flex()
        .flex_none()
        .h_full()
        .gap(0)
        .items_stretch()
        .when(Boolean(rightEl), (el) => el.child(barEnd(rightEl)))
        .when(Boolean(onClose), (el) =>
          el.child(
            zedIconBtn(c, {
              id: closeId,
              icon: "x",
              tip: t("common.close"),
              size: h,
              flush: true,
              onClick: onClose!,
            })
          )
        )
    );
}

/** The foot of a dialog or popup: text at the inset on the left, flush buttons up to the right edge. */
export function zedDlgFoot(
  c: ThemePalette,
  {
    leftEl = null,
    rightEl = null,
    h = UI.modalBarH,
  }: {
    leftEl?: Element | null;
    rightEl?: BarItems;
    /** A popup passes the smaller `UI.dlgFootH`. */
    h?: number;
  }
): Element {
  return h_flex()
    .flex_none()
    .w_full()
    .min_w(0)
    .h(h)
    .pl(UI.inset)
    .border_t(1)
    .border_color(c.ruleOnPopover)
    .items_center()
    .justify_between()
    .gap(8)
    .child(
      div()
        .flex_1()
        .min_w(0)
        .h_full()
        .flex()
        .items_center()
        .when(Boolean(leftEl), (el) => el.child(leftEl!))
    )
    .when(Boolean(rightEl), (el) => el.child(barEnd(rightEl)));
}

/**
 * Body of a confirmation: head, message, Cancel and the action. Goes inside `zedDialogFrame`, whose
 * `onKeyDown` maps plain Enter to `onConfirm`; with a button focused by Tab, Enter presses that one.
 */
export function zedConfirm(
  c: ThemePalette,
  {
    idPrefix = "confirm",
    title,
    subject = null,
    message,
    note = null,
    confirmLabel,
    cancelLabel = null,
    destructive = false,
    busy = false,
    secondary = null,
    onConfirm,
    onCancel,
  }: {
    /** Ids are `<prefix>-close`, `-cancel`, `-secondary` and `-ok`. */
    idPrefix?: string;
    title: string;
    /** What the action is about, and where it lives: "orders-api · main · @build-box". */
    subject?: { title: string; place: string } | null;
    /** Text, or a ready element that brings its own padding (a scroll region). */
    message: string | Element;
    /** A second paragraph: what else the action does. */
    note?: { text: string; danger?: boolean } | null;
    confirmLabel: string;
    cancelLabel?: string | null;
    destructive?: boolean;
    busy?: boolean;
    secondary?: { label: string; variant?: string; onClick: (cx: Context) => void } | null;
    onConfirm: (cx: Context) => void;
    onCancel: (cx: Context) => void;
  }
): Element {
  const cancel = (_ev: ClickEvent, cx: Context): void => {
    if (!busy) onCancel(cx);
  };
  return v_flex()
    .w_full()
    .bg(c.popover)
    .overflow_hidden()
    .child(
      zedDlgHead(c, {
        icon: destructive ? "alert-triangle" : "info",
        iconColor: destructive ? c.error : c.muted,
        title,
        onClose: cancel,
        closeId: `${idPrefix}-close`,
      })
    )
    .when(Boolean(subject), (el) =>
      el.child(
        v_flex()
          .w_full()
          .flex_none()
          .px(UI.inset)
          .pt(8)
          .gap(2)
          .child(flexTruncateText(subject!.title, { size: UI.fsBody, weight: "medium", color: c.fg, flex: false }))
          .when(Boolean(subject!.place), (x) =>
            x.child(flexTruncateText(subject!.place, { size: UI.fsSub, color: c.muted, flex: false }))
          )
      )
    )
    .child(
      typeof message === "string"
        ? div()
            .px(UI.inset)
            .pt(8)
            .pb(note ? 0 : 16)
            .text_size(UI.fsBody)
            .text_color(c.muted)
            .child(message)
        : message
    )
    .when(Boolean(note), (el) =>
      el.child(
        div()
          .px(UI.inset)
          .pt(8)
          .pb(16)
          .text_size(UI.fsBody)
          .text_color(note!.danger ? c.error : c.muted)
          .child(note!.text)
      )
    )
    .child(
      zedDlgFoot(c, {
        rightEl: [
          zedBtn(c, {
            id: `${idPrefix}-cancel`,
            label: cancelLabel || t("common.cancel"),
            variant: "ghost",
            flush: true,
            minW: 64,
            disabled: busy,
            onClick: cancel,
          }),
          secondary &&
            zedBtn(c, {
              id: `${idPrefix}-secondary`,
              label: secondary.label,
              variant: secondary.variant || "default",
              flush: true,
              minW: 64,
              disabled: busy,
              onClick: (_ev, cx) => secondary.onClick(cx),
            }),
          zedBtn(c, {
            id: `${idPrefix}-ok`,
            label: confirmLabel,
            kbd: busy ? null : "↵",
            variant: destructive ? "danger" : "primary",
            flush: true,
            minW: 64,
            disabled: busy,
            confirmRequired: destructive,
            onClick: (_ev, cx) => onConfirm(cx),
          }),
        ],
      })
    );
}

/**
 * A raised card. A dialog has layered shadows, NEVER on the same div as overflow_hidden. A popup has
 * a solid edge instead: the host sizes its surface to the card, so a shadow would be cut off there.
 */
export function zedFloatCard(
  c: ThemePalette,
  {
    id = null,
    width = null,
    height = null,
    maxW = null,
    maxH = null,
    radius = 0,
    bg = null,
    elevation = "dialog",
    stopProp = true,
    child,
  }: {
    id?: string | null;
    width?: number | `${number}%` | null;
    height?: number | `${number}%` | null;
    maxW?: number | `${number}%` | null;
    maxH?: number | `${number}%` | null;
    radius?: number;
    bg?: Color | null;
    elevation?: "dialog" | "popup" | string;
    stopProp?: boolean;
    child: Element;
  }
): Element {
  const fill = (el: Element): Element => (height != null ? el.size_full() : el.w_full());
  let inner = v_flex()
    .relative()
    .bg(bg || c.popover)
    .rounded(radius)
    .overflow_hidden()
    .child(child);
  inner = fill(inner);

  let layer1 = div().relative().rounded(radius);
  if (elevation === "popup") {
    layer1 = layer1.border_1().border_color(c.borderStrong).child(inner);
  } else {
    inner = inner.child(div().absolute().top(0).left(0).right(0).border_t(1).border_color(c.rimTop));
    const layer3 = fill(div().rounded(radius).shadow_lg().border_1().border_color(c.floatEdge)).child(inner);
    const layer2 = fill(div().rounded(radius).shadow_xl()).child(layer3);
    layer1 = layer1.shadow_2xl().child(layer2);
  }
  if (id) layer1 = layer1.id(id);
  if (width != null) layer1 = layer1.w(width);
  else layer1 = layer1.w_full();
  if (height != null) layer1 = layer1.h(height);
  if (maxW != null) layer1 = layer1.max_w(maxW);
  if (maxH != null) layer1 = layer1.max_h(maxH);
  if (stopProp) layer1 = layer1.on_mouse_down("left", (_e, cx) => cx.stop_propagation());
  return layer1;
}

export function zedDialogFrame(
  c: ThemePalette,
  {
    id = "dlg-frame",
    width = 560,
    height = null,
    centered = false,
    modal = false,
    onClose = null,
    focusHandle = null,
    onKeyDown: onModKeyDown = null,
    captureEscape = false,
    claimTab = false,
    allow,
    child,
  }: {
    id?: string;
    width?: number;
    height?: number | `${number}%` | null;
    /** For a confirmation. Any other dialog has its top edge where one of `UI.dialogH` is centered. */
    centered?: boolean;
    modal?: boolean;
    onClose?: ((cx: Context) => void) | null;
    focusHandle?: FocusHandle | null;
    onKeyDown?: ((ev: KeyEvent, cx: Context) => void) | null;
    captureEscape?: boolean;
    /** Tab and Shift+Tab go to `onKeyDown` instead of moving between the dialog's controls. */
    claimTab?: boolean;
    allow?: UiAllowFn<any>;
    child: Element;
  }
): Element {
  const onKeyDown = frameKeyHandler(commitFocusRing(), focusHandle, claimTab, onModKeyDown);
  const wrapPrim = id
    ? mountPrimitive(`${id}-wrap`, createOverlay, {
        modal: Boolean(modal),
        open: true,
        allow,
        onClose: onClose ? (m: UiActionMeta) => onClose((m.cx ?? {}) as Context) : null,
        onEscape: onClose ? (m: UiActionMeta) => onClose((m.cx ?? {}) as Context) : null,
        onFocus: focusHandle ? () => focusHandle.focus?.() : null,
        onKey: onKeyDown
          ? (key: string, m: UiActionMeta) => onKeyDown(resolveKeyEvent(key, m), (m.cx ?? {}) as Context)
          : null,
      })
    : null;
  const scrimPrim =
    id && !modal && onClose
      ? zedParentScope(`${id}-wrap`, () =>
          mountPrimitive(`${id}-scrim`, createAction, {
            role: "button",
            label: t("common.dismissDialog"),
            allow,
            onClick: (m: UiActionMeta) =>
              wrapPrim ? wrapPrim.invoke("dismiss", {}, m) : onClose((m.cx ?? {}) as Context),
          })
        )
      : null;
  const card = zedFloatCard(c, {
    id,
    width,
    height,
    maxW: "96%",
    maxH: centered ? "92%" : "100%",
    radius: 0,
    bg: c.popover,
    stopProp: true,
    child,
  });
  return (
    withFrameFocusKeys(div(), onKeyDown, captureEscape && Boolean(onKeyDown))
      .id(`${id}-wrap`)
      .relative()
      .size_full()
      .flex()
      .items_center()
      .justify_center()
      .p(24)
      .when(Boolean(focusHandle), (el) => el.track_focus(focusHandle!))
      // Only opt in when the dialog has a local layer to dismiss before the host closes it.
      .when(captureEscape && Boolean(onKeyDown), (el) =>
        el.key_context("KeepPopup").on_action("keep_popup_escape", (_ev, cx) => {
          cx.stop_propagation();
          onKeyDown!(resolveKeyEvent("escape", { cx, source: "user" }), cx);
        })
      )
      .when(Boolean(onKeyDown), (el) =>
        el.on_key_down((ev, cx) =>
          wrapPrim
            ? wrapPrim.invoke("key", { key: String((ev as any)?.key ?? ""), raw: true }, { ev, cx, source: "user" })
            : onKeyDown!(ev, cx)
        )
      )
      .child(
        div()
          .id(`${id}-scrim`)
          .absolute()
          .inset_0()
          .bg(c.scrim)
          .on_mouse_down("left", (ev, cx) => {
            cx.stop_propagation();
            if (!modal && onClose) {
              if (scrimPrim) scrimPrim.invoke("click", {}, { ev, cx, source: "user" });
              else onClose(cx);
            }
          })
      )
      .child(centered ? card : v_flex().relative().w_full().h(UI.dialogH).max_h("92%").items_center().child(card))
  );
}

export function bindPopupEscapeKey(cx: KeepCx | null | undefined): void {
  try {
    cx?.bind_keys?.([{ keystroke: "escape", action: "keep_popup_escape", context: "KeepPopup" }]);
  } catch {}
}

export function zedPopupFrame(
  c: ThemePalette,
  {
    id = "popup-frame",
    width = null,
    focusHandle = null,
    onKeyDown: onModKeyDown = null,
    onEscape = null,
    claimTab = false,
    allow,
    child,
  }: {
    id?: string;
    width?: number | null;
    focusHandle?: FocusHandle | null;
    onKeyDown?: ((ev: KeyEvent, cx: Context) => void) | null;
    onEscape?: ((cx: Context) => void) | null;
    /** Tab and Shift+Tab go to `onKeyDown` instead of moving between the popup's controls. */
    claimTab?: boolean;
    allow?: UiAllowFn<any>;
    child: Element;
  }
): Element {
  const onKeyDown = frameKeyHandler(commitFocusRing(), focusHandle, claimTab, onModKeyDown);
  const prim = id
    ? mountPrimitive(id, createOverlay, {
        modal: false,
        open: true,
        allow,
        onEscape: onEscape ? (m: UiActionMeta) => onEscape((m.cx ?? {}) as Context) : null,
        onClose: onEscape ? (m: UiActionMeta) => onEscape((m.cx ?? {}) as Context) : null,
        onFocus: focusHandle ? () => focusHandle.focus?.() : null,
        onKey: onKeyDown
          ? (key: string, m: UiActionMeta) => onKeyDown(resolveKeyEvent(key, m), (m.cx ?? {}) as Context)
          : null,
      })
    : null;
  // Presses must reach the frame, which takes the keyboard back, so the card does not stop them.
  const card = zedFloatCard(c, { id, width, elevation: "popup", stopProp: false, child });
  return withFrameFocusKeys(card, onKeyDown, Boolean(onEscape))
    .when(Boolean(onEscape), (x) =>
      x.key_context("KeepPopup").on_action("keep_popup_escape", (ev, c2) => {
        if (prim) prim.invoke("dismiss", {}, { ev, cx: c2, source: "user" });
        else onEscape!(c2);
      })
    )
    .when(Boolean(focusHandle), (x) => x.track_focus(focusHandle!))
    .when(Boolean(onKeyDown), (x) =>
      x.on_key_down((ev, c2) => {
        if (prim)
          prim.invoke("key", { key: String((ev as any)?.key ?? ""), raw: true }, { ev, cx: c2, source: "user" });
        else onKeyDown!(ev, c2);
      })
    );
}

export function zedSwitch(
  c: ThemePalette,
  id: string,
  checked: boolean,
  onClick: (ev: ClickEvent, cx: Context) => void,
  opts: { label: string; disabled?: boolean; confirmRequired?: boolean; allow?: UiAllowFn<any> }
): Element {
  const disabled = Boolean(opts?.disabled);
  const prim = mountPrimitive(id, createToggle, {
    label: opts?.label ?? null,
    checked,
    enabled: !disabled,
    confirmRequired: opts?.confirmRequired,
    allow: opts?.allow,
    onToggle: (_next: boolean, m: UiActionMeta) => onClick((m.ev ?? {}) as ClickEvent, (m.cx ?? {}) as Context),
  });
  // The knob fills the track's height inside one equal padding, so the space above and below it
  // is the same rounded inset at any zoom; a knob with its own height and a `top` inset sits a
  // device pixel off center whenever the leftover is odd. It slides by a relative `left` offset.
  let el = h_flex()
    .id(id)
    .flex_none()
    .w(UI.switchW)
    .h(UI.switchH)
    .p(2)
    .rounded_full()
    .role("switch")
    .aria_selected(checked)
    .bg(checked ? c.accent : c.disabled);
  if (disabled) {
    el = el.opacity(0.45);
  } else {
    el = el
      .cursor_pointer()
      .hover((sh) => sh.opacity(0.9))
      .on_click((ev, cx) => prim.invoke("toggle", {}, { ev, cx, source: "user" }));
  }
  el = el.child(
    div()
      .id(`${id}-knob`)
      .relative()
      .flex_none()
      .left(checked ? UI.switchW - UI.switchH : 0)
      .w(UI.switchH - 4)
      .h_full()
      .rounded_full()
      .bg(c.accentFg)
      .spring("left", { response: 180, damping: 0.88 })
  );
  if (disabled) return el;
  return withFocusStop(el, id, (cx) => void prim.invoke("toggle", {}, { cx, source: "user" }), {
    outside: true,
    round: true,
  });
}

/**
 * One of a few stored choices, chosen: an agent chip, or a segment when it stands on a `track`. Its label
 * is `fg`, the others `muted`.
 */
export function chosenLook(c: ThemePalette, el: Element, enabled = true, track = false): Element {
  return el.bg(track ? (enabled ? c.segOn : c.chosen) : enabled ? c.chosen : c.raised);
}

export function zedSeg<T extends string = string>(
  c: ThemePalette,
  idPrefix: string,
  options: Array<{ value: T; label: string; dot?: Color | null; tooltip?: string | null }>,
  value: T,
  onSelect: (value: T, cx: Context) => void,
  {
    flush = false,
    plain = false,
    h = UI.ctlH,
    enabled = true,
    allow,
  }: {
    flush?: boolean;
    /** No track: only the chosen segment has a fill. For a form where another control leads. */
    plain?: boolean;
    h?: number;
    enabled?: boolean;
    allow?: UiAllowFn<any>;
  } = {}
): Element {
  let box = h_flex()
    .flex_none()
    .rounded(0)
    .bg(plain ? "#00000000" : c.segTrack)
    .overflow_hidden()
    .items_stretch();
  if (idPrefix) box = box.id(idPrefix);
  box = flush ? box.h_full() : box.h(h);
  const selPrim = mountPrimitive(idPrefix, createSelection, {
    role: "segment",
    value,
    enabled,
    allow,
    options: options.map((o) => ({ key: o.value, label: o.label })),
    onSelect: (nextVal: string, m: UiActionMeta) => onSelect(nextVal as T, (m.cx ?? {}) as Context),
  });
  return box.children(
    zedParentScope(idPrefix, () =>
      options.map((opt) => {
        const on = opt.value === value;
        const cellId = `${idPrefix}-${opt.value}`;
        const cellPrim = mountPrimitive(idPrefix ? cellId : null, createAction, {
          role: "segment",
          label: opt.label,
          selected: on,
          value: opt.value,
          enabled,
          allow: (_a, _p, _s, m) => selPrim.allow("select", { value: opt.value }, m),
          onClick: (m: UiActionMeta) => {
            selPrim.invoke("select", { value: opt.value }, m);
          },
        });
        let cell = div()
          .id(cellId)
          .h_full()
          .px(flush ? UI.inset : 8)
          .role("button")
          .aria_selected(on)
          .relative()
          .flex()
          .items_center()
          .justify_center()
          .text_size(UI.fsControl)
          .text_color(enabled ? (on ? c.fg : c.muted) : on ? c.dim : mixHex(c.disabled, c.dim, 0.4));
        if (on) cell = chosenLook(c, cell, enabled, !plain);
        if (enabled) {
          cell = cell
            .cursor_pointer()
            .hover((sh) => {
              if (!on) sh.bg(c.segHover).text_color(c.fg);
            })
            .on_click((ev, c2) => cellPrim.invoke("click", {}, { ev, cx: c2, source: "user" }));
        }
        if (opt.tooltip) cell = cell.tooltip(opt.tooltip);
        if (opt.dot) cell = cell.gap(5).child(div().size(6).flex_none().rounded_full().bg(opt.dot));
        cell = cell.child(opt.label);
        // One weight for every segment, so the control keeps its width when the choice changes.
        cell = cell.font_medium();
        if (!enabled || !idPrefix) return cell;
        return withFocusStop(cell, cellId, (c2) => void cellPrim.invoke("click", {}, { cx: c2, source: "user" }));
      })
    )
  );
}

export function zedStepper(
  c: ThemePalette,
  idPrefix: string,
  label: string,
  onMinus: (ev: ClickEvent, cx: Context) => void,
  onPlus: (ev: ClickEvent, cx: Context) => void,
  valueW = 56,
  stepperOpts?: {
    value: number;
    min: number;
    max: number;
    step?: number;
    enabled?: boolean;
    allow?: UiAllowFn<any>;
    onChange?: (nextValue: number, cx: Context) => void;
  }
): Element {
  const enabled = stepperOpts?.enabled !== false;
  const stepAmt = stepperOpts?.step ?? 1;
  const stepperPrim = mountPrimitive(
    idPrefix,
    createStepper,
    stepperOpts?.onChange
      ? {
          label,
          value: stepperOpts.value,
          min: stepperOpts.min,
          max: stepperOpts.max,
          step: stepAmt,
          enabled,
          allow: stepperOpts.allow,
          onChange: (nextVal: number, m: UiActionMeta) => stepperOpts.onChange?.(nextVal, (m.cx ?? {}) as Context),
        }
      : {
          label,
          value: stepperOpts?.value ?? 0,
          min: stepperOpts?.min ?? 0,
          max: stepperOpts?.max ?? 0,
          step: stepAmt,
          enabled,
          allow: stepperOpts?.allow,
          onDecrement: (m: UiActionMeta) => onMinus((m.ev ?? {}) as ClickEvent, (m.cx ?? {}) as Context),
          onIncrement: (m: UiActionMeta) => onPlus((m.ev ?? {}) as ClickEvent, (m.cx ?? {}) as Context),
        }
  );
  const { minusPrim, plusPrim } = zedParentScope(idPrefix || null, () => ({
    minusPrim: mountPrimitive(idPrefix ? `${idPrefix}-minus` : null, createAction, {
      role: "stepper",
      label: `${label} -`,
      value: label,
      enabled,
      allow: (_a, _p, _s, m) => stepperPrim.allow("step", { delta: -stepAmt }, m),
      onClick: (m: UiActionMeta) => {
        stepperPrim.invoke("step", { delta: -stepAmt }, m);
      },
    }),
    plusPrim: mountPrimitive(idPrefix ? `${idPrefix}-plus` : null, createAction, {
      role: "stepper",
      label: `${label} +`,
      value: label,
      enabled,
      allow: (_a, _p, _s, m) => stepperPrim.allow("step", { delta: stepAmt }, m),
      onClick: (m: UiActionMeta) => {
        stepperPrim.invoke("step", { delta: stepAmt }, m);
      },
    }),
  }));
  let minusBtn = div()
    .id(`${idPrefix}-minus`)
    .w(UI.ctlH)
    .h_full()
    .flex()
    .items_center()
    .justify_center()
    .text_size(UI.fsBody)
    .text_color(enabled ? c.muted : c.disabled);
  minusBtn = enabled
    ? minusBtn
        .cursor_pointer()
        .hover((sh) => sh.bg(c.hover).text_color(c.fg))
        .on_click((ev, cx) => minusPrim.invoke("click", {}, { ev, cx, source: "user" }))
    : minusBtn;

  let plusBtn = div()
    .id(`${idPrefix}-plus`)
    .w(UI.ctlH)
    .h_full()
    .flex()
    .items_center()
    .justify_center()
    .text_size(UI.fsBody)
    .text_color(enabled ? c.muted : c.disabled);
  plusBtn = enabled
    ? plusBtn
        .cursor_pointer()
        .hover((sh) => sh.bg(c.hover).text_color(c.fg))
        .on_click((ev, cx) => plusPrim.invoke("click", {}, { ev, cx, source: "user" }))
    : plusBtn;
  if (enabled && idPrefix) {
    minusBtn = withFocusStop(
      minusBtn,
      `${idPrefix}-minus`,
      (cx) => void minusPrim.invoke("click", {}, { cx, source: "user" })
    );
    plusBtn = withFocusStop(
      plusBtn,
      `${idPrefix}-plus`,
      (cx) => void plusPrim.invoke("click", {}, { cx, source: "user" })
    );
  }

  return h_flex()
    .flex_none()
    .h(UI.ctlH)
    .rounded(0)
    .bg(c.raised)
    .overflow_hidden()
    .child(minusBtn.child("−"))
    .child(
      div()
        .w(valueW)
        .text_size(UI.fsControl)
        .font_medium()
        .text_color(enabled ? c.fg : c.disabled)
        .flex()
        .items_center()
        .justify_center()
        .child(label)
    )
    .child(plusBtn.child("+"));
}

/**
 * Sidebar row motion when a thread changes place. Timings are in milliseconds.
 * `armMs` is the gap between the frame that draws a motion's start values and the
 * frame that sets its targets: GPUI adopts a new element's first value without animating.
 * Row and flight fades never use a native `delay`: GPUI counts it from the first frame that
 * declares the target, so a late or retargeted frame would shift or restart it, and a row
 * could take clicks while still invisible. A timer step starts each of those fades. Tints set
 * their target once and take no input, so they keep a native delay.
 */
export const SIDEBAR_MOTION = {
  armMs: 34,
  springResponse: 220,
  springDamping: 0.92,
  flightMs: 400,
  flightFadeMs: 100,
  flightEasing: "ease-in-out" as const,
  landShiftPx: 10,
  landFadeMs: 240,
  landFadeDelayMs: 120,
  ghostMs: 160,
  enterShiftPx: 6,
  enterFadeMs: 220,
  enterFadeDelayMs: 60,
  exitFadeMs: 140,
  tintAlpha: 0.3,
  tintFadeMs: 950,
  tintDelayMs: 150,
  landTintDelayMs: 240,
  shelfResizeMs: 200,
  shelfOpenMs: 260,
  shelfCloseMs: 200,
  shelfContentFadeInMs: 220,
  shelfContentFadeOutMs: 130,
  shelfShadowMs: 160,
  userMoveWindowMs: 4000,
  maxMovesPerFrame: 8,
} as const;

/** Where one thread row sits in the sidebar for one frame. */
export interface SidebarRowSlot {
  /** `top` for the scrolling list, `shelf:<key>` for a bottom shelf. */
  container: string;
  /** `attn`, `pinned`, `active`, `working`, `snoozed` or `settled`. */
  sec: string;
  /** Position and height inside the container. */
  y: number;
  h: number;
  /** Position inside the sidebar body, clamped to the container's visible area. */
  absY: number;
  /** The row is not drawn (collapsed section, no shelf budget, past "show more"). */
  hidden: boolean;
  /** The row is drawn but scrolled outside its container's visible area. */
  offscreen?: boolean;
  /** The container scrolls and its offset cannot be read (Herdr 0.1.17), so `absY` is a guess. */
  unmeasured?: boolean;
  /** Visible body range of the row's container, for clipping its departing copy. */
  viewLo?: number;
  viewHi?: number;
  /** The thread's live agent status when the row was placed. */
  status?: string;
}

/**
 * Where a sidebar row is drawn relative to its place in a flowing list. Rows stack in normal
 * flow, so each row starts where GPUI ended the one above it and adjacent rows share an edge at
 * any zoom (absolute `top`s and heights are rounded to device pixels separately and can leave
 * a 1px seam). When the layout moves a row, its content layer starts where the row was drawn
 * and springs to 0 (FLIP).
 */
export interface SidebarFlip {
  /** The row's place in its list, as laid out this frame. */
  y: number;
  /** Bumped when a move starts: the layer takes a new id, so its spring adopts `from` instead of travelling to it. */
  gen: number;
  /** Offset the layer starts at: where the row was drawn, relative to its new place. */
  from: number;
  /** When the layer's target became 0; null while it still holds `from`. */
  armedAt: number | null;
}

/**
 * Offset of a sidebar row spring `ms` after it started at rest `from` away from its target:
 * gpui-kit's damped spring (mass 1, ω = 2π / response, ζ = damping < 1). Sub-pixel rests are 0.
 */
export function sidebarSpringOffset(from: number, ms: number): number {
  if (from === 0 || ms <= 0) return from;
  const w = (2 * Math.PI * 1000) / SIDEBAR_MOTION.springResponse;
  const z = SIDEBAR_MOTION.springDamping;
  const wd = w * Math.sqrt(1 - z * z);
  const t = ms / 1000;
  const x = from * Math.exp(-z * w * t) * (Math.cos(wd * t) + ((z * w) / wd) * Math.sin(wd * t));
  return Math.abs(x) < 0.5 ? 0 : x;
}

/**
 * This frame's flip for a row laid out at `y`. A row the layout moved starts from where it is
 * drawn now, including what is left of a spring still under way.
 */
export function placeSidebarFlip(prev: SidebarFlip | undefined, y: number, now: number): SidebarFlip {
  if (!prev) return { y, gen: 0, from: 0, armedAt: null };
  if (prev.y === y) return prev;
  const drawn = prev.armedAt === null ? prev.from : sidebarSpringOffset(prev.from, now - prev.armedAt);
  return { y, gen: prev.gen + 1, from: drawn + prev.y - y, armedAt: null };
}

export type SidebarMoveKind = "glide" | "land" | "tint" | "enter" | "exit";

export interface SidebarMovePlan {
  tabId: string;
  kind: SidebarMoveKind;
  from: SidebarRowSlot | null;
  to: SidebarRowSlot | null;
  /** 1 when the row travels down the sidebar, -1 when it travels up. */
  dir: 1 | -1;
}

/**
 * A user action on a thread: the sections it can send the thread to and, when it only
 * moves a thread out of certain sections, those sections.
 */
export interface SidebarUserMove {
  at: number;
  secs: readonly string[];
  from?: readonly string[];
}

/**
 * Diffs two sidebar layouts into row motions.
 * - Measurable moves between containers travel above the list. A collapsed shelf
 *   uses its header as the endpoint. Offscreen and unmeasured moves land locally.
 * - Visibility changes within one container only travel for explicit user actions.
 * - A section change at the same position only tints the row. Neighbors displaced
 *   by the moving thread keep their list springs.
 * - New and removed rows: `enter` and `exit`.
 * A burst larger than `maxMovesPerFrame` (reconnect, bulk sync) plans nothing.
 */
export function planSidebarMotion(
  prev: Map<string, SidebarRowSlot> | null,
  next: Map<string, SidebarRowSlot>,
  userMoves: Record<string, SidebarUserMove> | null | undefined,
  now: number
): SidebarMovePlan[] {
  if (!prev) return [];
  const plans: SidebarMovePlan[] = [];
  for (const [tabId, to] of next) {
    const from = prev.get(tabId);
    if (!from) {
      if (!to.hidden) plans.push({ tabId, kind: "enter", from: null, to, dir: 1 });
      continue;
    }
    if (from.hidden && to.hidden) continue;
    const across = from.container !== to.container;
    const visibility = from.hidden !== to.hidden;
    if (!across && !visibility && from.sec === to.sec) continue;
    const visiblePath = !from.unmeasured && !to.unmeasured && !from.offscreen && !to.offscreen;
    // A collapsed group can change visibility for many stationary rows at once.
    // Only an explicit move should send one of those rows to the group header.
    const mark = userMoves?.[tabId];
    const toHeader =
      !!mark &&
      now >= mark.at &&
      now - mark.at <= SIDEBAR_MOTION.userMoveWindowMs &&
      mark.secs.includes(to.sec) &&
      (!mark.from || mark.from.includes(from.sec)) &&
      from.status === to.status;
    const travel = visiblePath && (across || (visibility ? toHeader : from.absY !== to.absY));
    const kind = travel ? "glide" : across || visibility ? "land" : "tint";
    plans.push({ tabId, kind, from, to, dir: to.absY >= from.absY ? 1 : -1 });
  }
  for (const [tabId, from] of prev) {
    if (!next.has(tabId) && !from.hidden) plans.push({ tabId, kind: "exit", from, to: null, dir: 1 });
  }
  return plans.length > SIDEBAR_MOTION.maxMovesPerFrame ? [] : plans;
}

/**
 * Step boundaries of a planned motion, in ms after it is armed. A motion starts at step 0;
 * when boundary `i` passes it moves to step `i + 1`, and the last boundary ends it.
 * - glide: 0 start, 1 flying, 2 flight may fade (destination out of view), 3 landed (tint shown), 4 tint fading
 * - land: 0 start, 1 ghost leaving, 2 row fading in and taking clicks, 3 ghost gone
 * - enter: 0 start, 1 row fading in and taking clicks
 * - tint / exit: 0 start, 1 animating
 */
/**
 * Syntax colors for `EditorState.new`, from the theme's terminal palette. The host's own defaults
 * are for dark surfaces, so every kind it knows gets a color here. A color that is hard to read on
 * one of the surfaces `on` gives way to its bright twin, where that one is readable on all of them.
 */
export function editorSyntaxColors(on: Color[] = []): Record<string, string> {
  const th = (frameTheme() || {}) as Record<string, string | undefined>;
  const readable = (color: string) => on.every((bg) => hexContrast(color, bg) >= 4.5);
  const ansi = (n: number): string | undefined => {
    const base = th[`ansi${n}`];
    const bright = th[`ansi${n + 8}`];
    return base && bright && !readable(base) && readable(bright) ? bright : base;
  };
  const map: Record<string, string | undefined> = {
    keyword: ansi(5),
    string: ansi(2),
    "string.escape": ansi(6),
    comment: th.dim,
    function: ansi(4),
    type: ansi(3),
    number: ansi(1),
    boolean: ansi(6),
    constant: ansi(6),
    variable: th.foreground,
    operator: th.text_muted || th.muted,
    punctuation: th.text_muted || th.muted,
  };
  const out: Record<string, string> = {};
  for (const [kind, color] of Object.entries(map)) if (color) out[kind] = color;
  return out;
}

export function fileExtensionColor(c: ThemePalette, ext: string): Color {
  if (ext === "ts" || ext === "tsx" || ext === "mts" || ext === "cts" || ext === "js" || ext === "jsx") {
    return c.accentText;
  }
  if (ext === "rs" || ext === "go") return c.blocked;
  if (ext === "md" || ext === "markdown" || ext === "mdx") return c.done;
  if (ext === "json" || ext === "jsonc" || ext === "toml" || ext === "yaml" || ext === "yml") return c.working;
  if (ext === "sh" || ext === "bash" || ext === "zsh" || ext === "py") return c.indigo;
  return c.muted;
}

export function sidebarMoveMarks(plan: SidebarMovePlan): number[] {
  const M = SIDEBAR_MOTION;
  switch (plan.kind) {
    case "glide": {
      const landed = M.armMs + M.flightMs;
      const fadeAt = landed - M.flightFadeMs;
      if (plan.to?.hidden) return [M.armMs, fadeAt, landed];
      return [M.armMs, fadeAt, landed, landed + M.armMs, landed + M.armMs + M.tintFadeMs + 50];
    }
    case "land": {
      const ghostGone = M.armMs + M.ghostMs + 40;
      if (plan.to?.hidden) return [M.armMs, ghostGone];
      const arrived = M.armMs + Math.max(M.landFadeDelayMs + M.landFadeMs, M.landTintDelayMs + M.tintFadeMs) + 50;
      return [M.armMs, M.armMs + M.landFadeDelayMs, ghostGone, arrived];
    }
    case "tint":
      return [M.armMs, M.armMs + M.tintDelayMs + M.tintFadeMs + 50];
    case "enter":
      return [M.armMs + M.enterFadeDelayMs, M.armMs + M.enterFadeDelayMs + M.enterFadeMs + 80];
    default:
      return [M.armMs, M.armMs + M.exitFadeMs + 40];
  }
}
