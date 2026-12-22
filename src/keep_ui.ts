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
  type InputState,
  type EditorState,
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
  createInlineEdit,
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
  if (_qaFrame && id) {
    _qaFrame.register(prim.toQaNode());
  }
  return prim;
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

export function zedInertRegion<T>(inert: boolean, fn: () => T): T {
  if (!_qaFrame) return fn();
  _qaFrame.pushInert(inert);
  try {
    return fn();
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
  if (!_qaFrame) return fn();
  const hasParent = Boolean(parentId && typeof _qaFrame.pushParent === "function");
  if (hasParent) _qaFrame.pushParent!(parentId!);
  _qaFrame.pushCollapsed(!expanded);
  try {
    return fn();
  } finally {
    _qaFrame.popCollapsed();
    if (hasParent) _qaFrame.popParent?.();
  }
}

export function zedScrollRegion(
  el: Element,
  id: string,
  scrollHandle: any,
  opts?: {
    qaId?: string | null;
    onScrollTo?: (offset: number, cx: any) => void;
    onScrollWheel?: ((ev: any, cx: any) => void) | null;
    trackScroll?: boolean;
    label?: string | null;
    meta?: Record<string, unknown>;
  }
): Element {
  let out = el.id(id);
  if (opts?.trackScroll && scrollHandle && typeof (out as any).track_scroll === "function") {
    out = (out as any).track_scroll(scrollHandle);
  }
  if (opts?.onScrollWheel && typeof (out as any).on_scroll_wheel === "function") {
    out = (out as any).on_scroll_wheel(opts.onScrollWheel);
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
  return out;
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
  // `interrupted` abort (which skips JS `finally`) cannot poison `_frameSnap` or `_qaFrame`.
  _qaFrame = null;
  _frameSnap = null;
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
    return fn();
  } finally {
    _qaFrame = null;
    _frameSnap = null;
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
  panelHeadH: 42,
  /** Overlay bars: dialog head and foot, toast, undo strip, banner, dormant bar. Flush actions fill them. */
  dlgHeadH: 32,
  dlgFootH: 32,
  colHeadH: 26,
  rowH: 30,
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
  switchW: 32,
  switchH: 18,
  popupPad: 0,
  popupPadTop: 0,
  popupPadBottom: 0,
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
 */
export function bindModTimerContext(cx: KeepCx | Record<string, any> | null | undefined): () => void | Promise<void> {
  if ((typeof checking === "function" && checking()) || !cx) {
    return () => {};
  }
  const entry: ModTimerEntry = {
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
  const unbindTimers = bindModTimerContext(cx);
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

/**
 * Tracks live InputState focus via gpui-base focus/blur events since
 * gpui-kit InputState exposes no is_focused()/focused() method.
 */
export function trackInputFocus<T extends InputState | null | undefined>(
  input: T,
  {
    initialFocused = false,
    notify = true,
    field = null,
    onFocus = null,
    onBlur = null,
  }: {
    initialFocused?: boolean;
    notify?: boolean;
    /** Name for an input outside dialogs, so `keepKeyboardAfterPress` in another mod leaves it focused. */
    field?: string | null;
    onFocus?: ((ev: any, cx: Context) => void) | null;
    onBlur?: ((ev: any, cx: Context) => void) | null;
  } = {}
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
    tTok.dim || "",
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
  const raised = resolveColor(tTok.raised, surface, isDark ? "#1a202d" : "#e6eaf1");
  const hover = resolveColor(tTok.hover, surface, isDark ? "#212838" : "#dde3ed");
  const selected = resolveColor(tTok.selected, surface, isDark ? "#24314a" : "#d5e2f7");
  const rawBorder: Color =
    typeof tTok.border === "string" && tTok.border.startsWith("#")
      ? (tTok.border as Color)
      : isDark
        ? "#1c212c"
        : "#dde2ec";
  const borderOpaque = compositeHex(rawBorder, surface, isDark ? "#1c212c" : "#dde2ec");
  const fg = resolveColor(tTok.foreground, surface, isDark ? "#f3f4f6" : "#111827");
  const muted = resolveColor(tTok.muted, surface, isDark ? "#9ca3af" : "#4b5563");
  const dim = resolveColor(tTok.dim, surface, isDark ? "#9aa3b2" : "#525965");

  const accent = resolveColor(tTok.accent, surface, isDark ? "#2563eb" : "#1d4ed8");
  const accentTextFallback = isDark ? (tTok.accent ? accent : "#60a5fa") : accent;
  const accentText = pickContrastColor(
    [tTok.accent_text, accentTextFallback, isDark ? mixHex(accent, "#ffffff", 0.45) : mixHex(accent, "#000000", 0.25)],
    [surface, chrome, popover, raised, selected],
    isDark ? "#60a5fa" : "#1d4ed8"
  );
  const accentFg = resolveColor(tTok.accent_foreground, accent, "#ffffff");
  const ring = tTok.ring ? resolveColor(tTok.ring, surface, accent) : isDark ? mixHex(accent, fg, 0.16) : accent;
  const inputBg = resolveColor(tTok.input, surface, raised);
  const solid = resolveColor(tTok.solid, surface, isDark ? "#f3f4f6" : "#111827");
  const solidFg = resolveColor(tTok.solid_foreground, solid, isDark ? "#08090b" : "#ffffff");

  const working = pickContrastColor([tTok.working], [surface, popover, chrome], isDark ? "#38bdf8" : "#0369a1");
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
    surface,
    background: baseBg,
    popover,
    raised,
    hover,
    hdrHover: mixHex(chrome, hover, isDark ? 0.5 : 0.45),
    selected,
    active: mixHex(selected, accent, isDark ? 0.12 : 0.1),
    btnBg: raised,
    inputBg,
    codeBg: isDark ? baseBg : mixHex(surface, chrome, 0.45),
    scrim: isDark ? "#020308a8" : withAlpha(fg, 0.29),
    rimTop: isDark ? "#ffffff20" : "#ffffffeb",
    floatEdge: isDark ? "#ffffff1a" : withAlpha(fg, 0.12),
    shadowBacking: isDark ? "#00000048" : withAlpha(fg, 0.08),
    rowAlt: withAlpha(fg, 0.025),
    border: rawBorder,
    borderSubtle: mixHex(surface, borderOpaque, 0.55),
    borderStrong: mixHex(borderOpaque, fg, isDark ? 0.18 : 0.16),
    focusBorder: ring,
    input: inputBg,
    fg,
    muted,
    dim,
    accent,
    accentText,
    accentFg,
    accentSurface: deriveTintedSurface(surface, accent, accentText, isDark ? 0.18 : 0.14),
    accentBorder: mixHex(surface, accent, isDark ? 0.42 : 0.48),
    solid,
    solidFg,
    selRail: ring,
    working,
    workingSurface: deriveTintedSurface(surface, working, working, isDark ? 0.16 : 0.14),
    workingBorder: mixHex(surface, working, isDark ? 0.4 : 0.46),
    blocked,
    blockedSurface: deriveTintedSurface(surface, blocked, blocked, isDark ? 0.16 : 0.16),
    blockedBorder: mixHex(surface, blocked, isDark ? 0.4 : 0.48),
    done,
    doneSurface: deriveTintedSurface(surface, done, done, isDark ? 0.16 : 0.14),
    doneBorder: mixHex(surface, done, isDark ? 0.4 : 0.46),
    diffAdd: done,
    diffDel: error,
    error,
    errorFg,
    errorSurface: deriveTintedSurface(surface, error, error, isDark ? 0.18 : 0.13),
    errorBorder: mixHex(surface, error, isDark ? 0.42 : 0.45),
    violet,
    violetSurface: deriveTintedSurface(surface, violet, violet, isDark ? 0.18 : 0.13),
    indigo,
    indigoSurface: deriveTintedSurface(surface, indigo, indigo, isDark ? 0.18 : 0.13),
    indigoSoft: deriveTintedSurface(surface, indigo, indigo, isDark ? 0.1 : 0.08),
    indigoBorder: mixHex(surface, indigo, isDark ? 0.4 : 0.45),
    sleeping: dim,
    sleepingSurface: mixHex(surface, chrome, 0.65),
    switchKnob: isDark ? fg : "#ffffff",
    switchKnobOff: muted,
  };

  _paletteCacheKey = key;
  _paletteCacheObj = out;
  if (_frameSnap) _frameSnap.palette = out;
  return out;
}

// ---------------------------------------------------------------------------
// Truncation & Flex Layout Primitives
// ---------------------------------------------------------------------------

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
  return out;
}

export function zedTab(el: Element, spec: Omit<ZedInteractiveSpec, "role"> & { selected?: boolean }): Element {
  let themed = el.role("tab").aria_selected(Boolean(spec.selected));
  if (spec.label) themed = themed.accessibility_label(spec.label);
  return zedInteractive(themed, { ...spec, role: "tab", cursorPointer: spec.cursorPointer ?? true });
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
  opacity = 1,
  allow,
  meta,
  onSelect = null,
  onScrollToItem = null,
}: {
  id: string;
  itemCount: number;
  rowHeight: number;
  keyFn: (index: number) => string;
  renderRange: (range: { start: number; end: number }) => Element[];
  items: Array<{ key: string; id?: string; label?: string }>;
  label?: string | null;
  selectedKey?: string | null;
  scrollHandle?: any;
  scrollbar?: boolean;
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
  let listEl: any = v_virtual_list(id, itemCount, rowHeight, keyFn, renderRange).size_full();
  if (opacity !== 1) listEl = listEl.opacity(opacity);
  if (scrollHandle && typeof listEl.track_scroll === "function") listEl = listEl.track_scroll(scrollHandle);
  if (onSelect) {
    listEl = listEl.on_item_click((key: string, c2: Context) =>
      prim.invoke("select", { itemKey: String(key ?? "") }, { cx: c2, source: "user" })
    );
  }
  if (!scrollbar) return listEl as Element;
  return div()
    .relative()
    .size_full()
    .child(listEl as Element)
    .child(Scrollbar.vertical(id).viewport_from_layout().absolute().inset_0());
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
  let el: any = Editor.new(editorState).text_size(fontSize);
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

export function zedInlineEdit(
  el: Element,
  spec: {
    id: string;
    label?: string | null;
    value: string;
    editing: boolean;
    enabled?: boolean;
    stopProp?: boolean;
    allow?: UiAllowFn<any>;
    meta?: Record<string, unknown>;
    onBegin: (cx: Context) => void;
    onClick?: ((ev: ClickEvent, cx: Context) => void) | null;
    onRightClick?: ((ev: MouseButtonEvent, cx: Context) => void) | null;
    onSetValue: (next: string, opts: { replace: boolean }, cx: Context) => void;
    onCommit: (cx: Context) => void;
    onCancel: (cx: Context) => void;
  }
): Element {
  let out = el.id(spec.id);
  const enabled = spec.enabled !== false;
  const prim = mountPrimitive(spec.id, createInlineEdit, {
    label: spec.label ?? spec.value,
    value: spec.value,
    editing: spec.editing,
    enabled,
    allow: spec.allow,
    meta: spec.meta,
    onBegin: (m: UiActionMeta) => spec.onBegin((m.cx ?? {}) as Context),
    onSetValue: (next: string, opts: { replace: boolean }, m: UiActionMeta) =>
      spec.onSetValue(next, opts, (m.cx ?? {}) as Context),
    onCommit: (m: UiActionMeta) => spec.onCommit((m.cx ?? {}) as Context),
    onCancel: (m: UiActionMeta) => spec.onCancel((m.cx ?? {}) as Context),
  });
  if (enabled) {
    out = out.cursor_pointer();
    if (spec.stopProp) out = out.on_mouse_down("left", (_ev, cx) => cx?.stop_propagation?.());
    out = out.on_click((ev, cx) => {
      if (spec.stopProp) cx?.stop_propagation?.();
      if ((ev as any)?.click_count >= 2) prim.invoke("begin_edit", {}, { ev, cx, source: "user" });
      else spec.onClick?.(ev, cx);
    });
    if (spec.onRightClick) {
      out = out.on_mouse_down("right", (ev, cx) => {
        cx?.stop_propagation?.();
        spec.onRightClick?.(ev, cx);
      });
    }
  }
  return out;
}

export function zedIconBtn(
  c: ThemePalette,
  {
    id,
    icon,
    tip = "",
    active = false,
    bordered = false,
    flush = false,
    bg = null,
    hoverBg = null,
    color = null,
    activeBg = null,
    activeUnderline = null,
    onClick,
    onMouseDown = null,
    activeColor = null,
    size = UI.iconBtn,
    iconSize = UI.icon,
    quiet = false,
    disabled = false,
    confirmRequired = false,
    allow,
  }: {
    id: string;
    icon: string;
    tip?: string;
    active?: boolean;
    bordered?: boolean;
    flush?: boolean;
    bg?: Color | null;
    hoverBg?: Color | null;
    color?: Color | null;
    activeBg?: Color | null;
    activeUnderline?: Color | null;
    onClick?: (ev: ClickEvent, cx: Context) => void;
    onMouseDown?: ((ev: MouseButtonEvent, cx: Context) => void) | null;
    activeColor?: Color | null;
    size?: number;
    iconSize?: number;
    quiet?: boolean;
    disabled?: boolean;
    confirmRequired?: boolean;
    allow?: UiAllowFn<any>;
  }
): Element {
  const prim = mountPrimitive(id, createAction, {
    role: "button",
    label: tip || icon,
    enabled: !disabled,
    selected: Boolean(active),
    confirmRequired: Boolean(confirmRequired),
    allow,
    onClick: onClick ? (m: UiActionMeta) => onClick((m.ev ?? {}) as ClickEvent, (m.cx ?? {}) as Context) : null,
    onMouseDownLeft: onMouseDown
      ? (m: UiActionMeta) => onMouseDown((m.ev ?? {}) as MouseButtonEvent, (m.cx ?? {}) as Context)
      : null,
  });
  const fg = disabled ? c.dim : active ? activeColor || c.fg : color || c.muted;
  const idleBg: Color = active ? activeBg || bg || c.selected : bg || (bordered ? c.btnBg : "#00000000");
  const hovBg: Color = active ? activeBg || c.selected : hoverBg || c.hover;
  let el = div()
    .flex_none()
    .rounded(0)
    .bg(idleBg)
    .when(active && Boolean(activeUnderline), (x) => x.border_b(2).border_color(activeUnderline!))
    .opacity(disabled ? 0.42 : quiet && !active ? 0.72 : 1)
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
    .child(svg(I(icon)).w(iconSize).h(iconSize).text_color(fg));
  if (id) el = el.id(id);
  el = flush ? el.w(size || 38).h_full() : el.w(size).h(size);
  if (tip) el = el.tooltip(tip);
  return el;
}

export function zedBtn(
  c: ThemePalette,
  {
    id,
    label,
    icon = null,
    kbd = null,
    variant = "default",
    size = "sm",
    flush = false,
    minW = null,
    onClick,
    onMouseDown = null,
    tooltip = null,
    disabled = false,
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
    onClick?: (ev: ClickEvent, cx: Context) => void;
    onMouseDown?: ((ev: MouseButtonEvent, cx: Context) => void) | null;
    tooltip?: string | null;
    disabled?: boolean;
    confirmRequired?: boolean;
    allow?: UiAllowFn<any>;
  }
): Element {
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
    hovBg = c.errorSurface;
  } else if (variant === "warn") {
    bg = c.blockedSurface;
    fg = c.blocked;
    hovBg = c.blockedSurface;
  } else if (variant === "ghost") {
    bg = "#00000000";
    fg = c.muted;
    hovBg = c.hover;
  }

  if (disabled) {
    bg = c.raised;
    fg = c.dim;
  }

  const prim = mountPrimitive(id, createAction, {
    role: "button",
    label: label || tooltip || icon || id || "",
    enabled: !disabled,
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
  if (minW != null) el = el.min_w(minW);
  if (tooltip) el = el.tooltip(tooltip);

  if (!disabled) {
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
  } else {
    el = el.opacity(0.55);
  }

  if (icon)
    el = el.child(
      svg(I(icon))
        .w(size === "xs" ? UI.iconSm : UI.icon)
        .h(size === "xs" ? UI.iconSm : UI.icon)
        .text_color(fg)
    );
  if (label != null && label !== "") {
    let lbl = div()
      .text_size(size === "xs" ? UI.fsSub : UI.fsControl)
      .text_color(fg)
      .child(label);
    lbl = variant === "primary" || variant === "danger" ? lbl.font_semibold() : lbl.font_medium();
    el = el.child(lbl);
  }
  if (kbd) {
    el = el.child(div().text_size(UI.fsMeta).opacity(0.72).text_color(fg).child(kbd));
  }
  return el;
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
  return row.child(content);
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
    invalid = false,
    focused = null,
    enabled = true,
    noFocusBorder = false,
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
    invalid?: boolean;
    focused?: boolean | null;
    enabled?: boolean;
    noFocusBorder?: boolean;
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
  const bg: Color = invalid ? c.errorSurface : quiet && !isFocused ? "#00000000" : c.inputBg;
  // A standing field has a 1px border that takes the focus or error color; a quiet field sits in
  // its surface and only marks focus with a bottom line.
  const edge: Color = invalid ? c.error : isFocused ? c.focusBorder : c.border;
  let el = Input.new(input)
    .rounded(0)
    .bg(bg)
    .when(!noFocusBorder && !quiet, (x) => x.border_1().border_color(edge))
    .when(!noFocusBorder && quiet && (invalid || isFocused), (x) =>
      x.border_b(2).border_color(invalid ? c.error : c.focusBorder)
    )
    .text_size(textSize)
    .text_color(textColor || c.fg);
  if (fontFamily) el = el.font_family(fontFamily);
  if (id) el = el.id(id);
  if (flex) el = el.flex_1().min_w(0);
  if (w != null) el = el.w(w);
  if (hFull) el = el.h_full();
  else if (h != null) el = el.h(h);
  if (px != null) el = el.px(px);
  if (id) registerTextFieldPrimitive(id, input, { cx, label, placeholder, focused: isFocused, enabled });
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
    hoverBg = null,
    invalid = false,
    focused = null,
    leading = null,
    placeholderIcon = null,
    placeholderIconSize = 13,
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
    hoverBg?: Color | null;
    invalid?: boolean;
    focused?: boolean | null;
    leading?: Element | null;
    /** An icon that belongs to the placeholder: it shows while the field is empty. */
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
  const bg: Color = invalid ? c.errorSurface : quiet && !isFocused ? "#00000000" : c.inputBg;
  // A standing bar has a 1px border in the focus or error color; a flush bar (it fills a header)
  // and a quiet one keep the bottom focus line.
  const boxed = !flush && !quiet;
  const edge: Color = invalid ? c.error : isFocused ? c.focusBorder : c.border;
  let wrap = h_flex()
    .when(flex, (x) => x.flex_1().min_w(0))
    .when(!flex, (x) => x.flex_none().w_full())
    .h(h)
    .rounded(0)
    .px(padX)
    .gap(itemGap)
    .bg(bg)
    .when(boxed, (x) => x.border_1().border_color(edge))
    .when(!boxed && (invalid || isFocused), (x) => x.border_b(2).border_color(invalid ? c.error : c.focusBorder))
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
  const lead =
    placeholderIcon && !input.value()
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
  return wrap;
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
  const iconDim = isXs ? 11 : 12;
  const fs = isXs ? UI.fsMeta : UI.fsSub;

  let el = h_flex().flex_none().h(h).px(px).rounded(2).bg(pillBg).items_center().gap(gap);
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
    }
  }
  if (dot) {
    let dotEl = div().w(5).h(5).rounded_full().bg(toneStyle.fg);
    if (pulseDot) dotEl = dotEl.loop("opacity", { from: 0.4, to: 1, period: 1150 });
    el = el.child(dotEl);
  }
  if (icon) {
    let iconEl = svg(I(icon)).w(iconDim).h(iconDim).flex_none().text_color(toneStyle.fg);
    if (spin) iconEl = iconEl.spin(900);
    el = el.child(iconEl);
  }
  if (maxW != null) {
    return el.child(flexTruncateText(label, { size: fs, color: toneStyle.fg, weight: fontWeight, flex: false, maxW }));
  }
  const textEl = div().text_size(fs).text_color(toneStyle.fg).child(label);
  return el.child(fontWeight === "semibold" ? textEl.font_semibold() : textEl.font_medium());
}

function folderLeaf(folder: string | null | undefined): string {
  const parts = String(folder || "")
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean);
  return parts[parts.length - 1] || String(folder || "");
}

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
  return atPrefix ? `@${raw}` : raw;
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
    size = "xs",
    maxW = 128,
    showLocalIcon = false,
    onClick = null,
    tooltip = null,
  }: {
    id?: string | null;
    machine?: string | null;
    label?: string | null;
    online?: boolean;
    size?: "sm" | "xs";
    maxW?: number | null;
    showLocalIcon?: boolean;
    onClick?: ((ev: ClickEvent, cx: Context) => void) | null;
    tooltip?: string | null;
  } = {}
): Element {
  const isLocal = !machine || machine === "local";
  const text = label || formatHostLabel(machine ?? null);
  return zedPill(c, {
    id,
    label: text,
    tone: online ? "neutral" : "error",
    surface: online ? "raised" : "tinted",
    size,
    maxW,
    dot: !online,
    icon: online && isLocal && showLocalIcon ? "monitor" : null,
    onClick,
    tooltip,
  });
}

export function zedKbd(c: ThemePalette, text: string): Element {
  return div().flex_none().text_size(UI.fsMeta).text_color(c.dim).child(text);
}

export function zedColHead(
  c: ThemePalette,
  leftLabel: string,
  rightEl: Element | string | number | null = null,
  borderTop = false
): Element {
  let el = h_flex()
    .flex_none()
    .w_full()
    .min_w(0)
    .h(UI.colHeadH)
    .px(12)
    .bg(c.chrome)
    .when(borderTop, (x) => x.mt(4))
    .items_center()
    .justify_between()
    .gap(8)
    .child(
      flexTruncateText(String(leftLabel || "").toUpperCase(), {
        size: UI.fsMeta,
        color: c.dim,
        fontWeight: "semibold",
      })
    );
  if (rightEl != null) {
    el = el.child(
      typeof rightEl === "string" || typeof rightEl === "number"
        ? div().text_size(UI.fsMeta).text_color(c.dim).flex_none().child(String(rightEl))
        : rightEl
    );
  }
  return el;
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
  }: {
    icon?: string | null;
    iconColor?: Color | null;
    title: string;
    titleAccessory?: Element | null;
    rightEl?: Element | null;
    onClose?: ((ev: ClickEvent, cx: Context) => void) | null;
    closeId?: string;
  }
): Element {
  return h_flex()
    .flex_none()
    .w_full()
    .min_w(0)
    .h(UI.dlgHeadH)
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
        .gap(7)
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
        .when(Boolean(rightEl), (el) => el.child(h_flex().h_full().items_center().child(rightEl!)))
        .when(Boolean(onClose), (el) =>
          el.child(
            zedIconBtn(c, {
              id: closeId,
              icon: "x",
              tip: t("common.close"),
              size: UI.dlgHeadH,
              iconSize: 14,
              flush: true,
              onClick: onClose!,
            })
          )
        )
    );
}

export function zedDlgFoot(
  c: ThemePalette,
  { leftEl = null, rightEl = null }: { leftEl?: Element | null; rightEl?: Element | null }
): Element {
  return h_flex()
    .flex_none()
    .w_full()
    .min_w(0)
    .h(UI.dlgFootH)
    .pl(12)
    .pr(0)
    .border_t(1)
    .border_color(c.border)
    .items_stretch()
    .justify_between()
    .gap(8)
    .child(
      div()
        .flex_1()
        .min_w(0)
        .flex()
        .items_center()
        .when(Boolean(leftEl), (el) => el.child(leftEl!))
    )
    .when(Boolean(rightEl), (el) => el.child(h_flex().flex_none().h_full().gap(0).items_stretch().child(rightEl!)));
}

/**
 * Multi-layer unclipped elevation shadow card: NEVER places overflow_hidden on the same div as shadow_*.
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
    .child(child)
    .child(div().absolute().top(0).left(0).right(0).border_t(1).border_color(c.rimTop));
  inner = fill(inner);

  let layer1 = div().relative().rounded(radius);
  if (elevation === "popup") {
    layer1 = layer1.shadow_md().border_1().border_color(c.floatEdge).child(inner);
  } else {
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
    maxH = "92%",
    modal = false,
    onClose = null,
    focusHandle = null,
    onKeyDown = null,
    captureEscape = false,
    allow,
    child,
  }: {
    id?: string;
    width?: number;
    height?: number | `${number}%` | null;
    maxH?: number | `${number}%` | null;
    modal?: boolean;
    onClose?: ((cx: Context) => void) | null;
    focusHandle?: FocusHandle | null;
    onKeyDown?: ((ev: KeyEvent, cx: Context) => void) | null;
    captureEscape?: boolean;
    allow?: UiAllowFn<any>;
    child: Element;
  }
): Element {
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
            label: "Dismiss dialog scrim",
            allow,
            onClick: (m: UiActionMeta) =>
              wrapPrim ? wrapPrim.invoke("dismiss", {}, m) : onClose((m.cx ?? {}) as Context),
          })
        )
      : null;
  return (
    div()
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
      .child(zedFloatCard(c, { id, width, height, maxW: "96%", maxH, radius: 0, bg: c.popover, stopProp: true, child }))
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
    onKeyDown = null,
    onEscape = null,
    allow,
    child,
  }: {
    id?: string;
    width?: number | null;
    focusHandle?: FocusHandle | null;
    onKeyDown?: ((ev: KeyEvent, cx: Context) => void) | null;
    onEscape?: ((cx: Context) => void) | null;
    allow?: UiAllowFn<any>;
    child: Element;
  }
): Element {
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
  let el = v_flex().id(id).relative().rounded(0).bg(c.popover).border_1().border_color(c.floatEdge).overflow_hidden();
  el = width != null ? el.w(width) : el.w_full();
  return el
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
    )
    .child(child)
    .child(div().absolute().top(0).left(0).right(0).border_t(1).border_color(c.rimTop));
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
    .bg(checked ? c.accent : c.raised);
  if (disabled) {
    el = el.opacity(0.45);
  } else {
    el = el
      .cursor_pointer()
      .hover((sh) => sh.opacity(0.9))
      .on_click((ev, cx) => prim.invoke("toggle", {}, { ev, cx, source: "user" }));
  }
  return el.child(
    div()
      .id(`${id}-knob`)
      .relative()
      .flex_none()
      .left(checked ? UI.switchW - UI.switchH : 0)
      .w(UI.switchH - 4)
      .h_full()
      .rounded_full()
      .bg(checked ? c.accentFg : c.switchKnobOff)
      .spring("left", { response: 180, damping: 0.88 })
  );
}

export function zedSeg<T extends string = string>(
  c: ThemePalette,
  idPrefix: string,
  options: Array<{ value: T; label: string }>,
  value: T,
  onSelect: (value: T, cx: Context) => void,
  {
    flush = false,
    h = UI.ctlH,
    enabled = true,
    allow,
  }: { flush?: boolean; h?: number; enabled?: boolean; allow?: UiAllowFn<any> } = {}
): Element {
  let box = h_flex().flex_none().rounded(0).bg(c.raised).overflow_hidden().items_stretch();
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
          .px(8)
          .role("button")
          .aria_selected(on)
          .bg(on ? c.selected : "#00000000")
          .flex()
          .items_center()
          .justify_center()
          .text_size(UI.fsControl)
          .text_color(enabled ? (on ? c.fg : c.muted) : c.dim);
        if (enabled) {
          cell = cell
            .cursor_pointer()
            .hover((sh) => {
              if (!on) sh.bg(c.hover).text_color(c.fg);
            })
            .on_click((ev, c2) => cellPrim.invoke("click", {}, { ev, cx: c2, source: "user" }));
        } else {
          cell = cell.opacity(0.45);
        }
        cell = cell.child(opt.label);
        return on ? cell.font_semibold() : cell.font_medium();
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
    .text_color(enabled ? c.muted : c.dim);
  minusBtn = enabled
    ? minusBtn
        .cursor_pointer()
        .hover((sh) => sh.bg(c.hover).text_color(c.fg))
        .on_click((ev, cx) => minusPrim.invoke("click", {}, { ev, cx, source: "user" }))
    : minusBtn.opacity(0.45);

  let plusBtn = div()
    .id(`${idPrefix}-plus`)
    .w(UI.ctlH)
    .h_full()
    .flex()
    .items_center()
    .justify_center()
    .text_size(UI.fsBody)
    .text_color(enabled ? c.muted : c.dim);
  plusBtn = enabled
    ? plusBtn
        .cursor_pointer()
        .hover((sh) => sh.bg(c.hover).text_color(c.fg))
        .on_click((ev, cx) => plusPrim.invoke("click", {}, { ev, cx, source: "user" }))
    : plusBtn.opacity(0.45);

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
        .text_color(c.fg)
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
  shelfChevMs: 150,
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
