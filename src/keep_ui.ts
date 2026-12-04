// Shared UI kit, palette tokens, layout helpers, and View lifecycle primitives for all keep-* mods.
// Authoritative copy: src/keep_ui.js (synced into each mods/keep-* folder by scripts/install.py).

import { div, svg } from "gpui-kit";
import type { ClickEvent, Color, Context, Element, FocusHandle, KeyEvent, MouseButtonEvent } from "gpui-kit";
import { h_flex, v_flex, type InputState } from "gpui-base";
import { settings as hostSettings, theme, shared, checking } from "herdr";
import { normalizeLocale, translate, type Locale } from "./keep_i18n.ts";
import { scheduleSafeTimer, setDefaultTimerProvider, registerLiveTimerResolver } from "./keep_client.ts";
import type { KeepCx, NormalizedKey, ThemePalette, TimerProvider, ViewScope } from "./keep_types.ts";

export function I(name: string): string {
  const s = String(name || "");
  return /\.[a-z0-9]+$/i.test(s) ? `mods/keep-sidebar/icons/${s}` : `mods/keep-sidebar/icons/${s}.svg`;
}

export function hostUiFontSize(): number {
  const v = Number((hostSettings?.() as Record<string, any> | null)?.ui_font_size);
  return Number.isFinite(v) && v >= 9 && v <= 24 ? v : 13;
}

export function hostCodeFont(): { family: string | null; size: number } {
  const hs = typeof hostSettings === "function" ? (hostSettings() as Record<string, any> | null) : null;
  const v = Number(hs?.font_size);
  return {
    family: (hs?.font_family as string | null) || null,
    size: Number.isFinite(v) && v >= 9 && v <= 28 ? v : 14,
  };
}

export const UI = {
  get fsTitle() {
    return Math.round((hostUiFontSize() + 1.5) * 10) / 10;
  },
  get fsBody() {
    return hostUiFontSize();
  },
  get fsControl() {
    return Math.round((hostUiFontSize() - 0.2) * 10) / 10;
  },
  get fsSub() {
    return Math.max(9.5, Math.round((hostUiFontSize() - 1) * 10) / 10);
  },
  get fsMeta() {
    return Math.max(9, Math.round((hostUiFontSize() - 2) * 10) / 10);
  },
  barH: 46,
  panelHeadH: 42,
  dlgHeadH: 36,
  dlgFootH: 36,
  colHeadH: 26,
  rowH: 30,
  btnH: 28,
  btnSmH: 24,
  iconBtn: 28,
  icon: 14,
  iconSm: 13,
  popupPad: 0,
  popupPadTop: 0,
  popupPadBottom: 0,
  popupMenuW: 244,
  popupSnoozeW: 264,
  popupFilterW: 244,
};

export function getHerdrHostLanguage(): Locale | null {
  const hs = typeof hostSettings === "function" ? (hostSettings() as Record<string, any> | null) : null;
  const fromHost = normalizeLocale(hs?.language || hs?.locale || hs?.ui_language);
  if (fromHost) return fromHost;
  return normalizeLocale(shared("keep.herdrLanguage"));
}

export function getLanguageSetting(): Locale | "system" {
  const lang = (shared("keep.settings") as Record<string, any> | null)?.language;
  return lang === "en" || lang === "ko" ? lang : "system";
}

export function getActiveLocale(): Locale {
  const pref = getLanguageSetting();
  if (pref === "en" || pref === "ko") return pref;
  return getHerdrHostLanguage() || normalizeLocale(shared("keep.systemLocale")) || "en";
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
const _timerDisposeHooks = new Set<() => void>();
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

export function registerTimerDisposeHook(fn: () => void): () => void {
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
export function bindModTimerContext(cx: KeepCx | Record<string, any> | null | undefined): () => void {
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
    for (const hook of _timerDisposeHooks) {
      try {
        hook();
      } catch {}
    }
  };
}

/**
 * Manages timer binding, safe async spawn, closure-token delayed callbacks, and teardown for a view.
 */
export function createViewScope(
  view: Record<string, any> | null | undefined,
  cx: KeepCx | Record<string, any> | null | undefined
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
      try {
        unbindTimers?.();
      } catch {}
      const pending = [...cleanups];
      cleanups.clear();
      for (const fn of pending) {
        try {
          fn?.();
        } catch {}
      }
    },
  };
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
    }: { cx?: KeepCx | null; showLoadingDelayMs?: number; keepErrorUntilSettled?: boolean } = {}
  ): Promise<{ stale: boolean; value?: T; error?: unknown }> {
    const gen = ++this._gen;
    if (this._cancelDelay) {
      this._cancelDelay();
      this._cancelDelay = null;
    }
    this.loading = true;
    this.loadingMore = false;
    this.showLoading = showLoadingDelayMs <= 0;
    if (!keepErrorUntilSettled) {
      this.error = null;
    }
    this._sync(cx);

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

/**
 * Tracks live InputState focus via gpui-base focus/blur events since
 * gpui-kit InputState exposes no is_focused()/focused() method.
 */
export function trackInputFocus<T extends InputState | null | undefined>(
  input: T,
  {
    initialFocused = false,
    onFocus = null,
    onBlur = null,
  }: {
    initialFocused?: boolean;
    onFocus?: ((ev: any, cx: Context) => void) | null;
    onBlur?: ((ev: any, cx: Context) => void) | null;
  } = {}
): T {
  if (!input || typeof input !== "object") return input;
  const inpAny = input as Record<string, any>;
  if (!_inputFocusState.has(input)) {
    _inputFocusState.set(input, Boolean(initialFocused));
    if (typeof inpAny.on === "function") {
      try {
        inpAny.on("focus", (ev: any, cx: Context) => {
          _inputFocusState.set(input, true);
          onFocus?.(ev, cx);
        });
      } catch {}
      try {
        inpAny.on("blur", (ev: any, cx: Context) => {
          _inputFocusState.set(input, false);
          onBlur?.(ev, cx);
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

let _paletteCacheKey = "";
let _paletteCacheObj: ThemePalette | null = null;

export function C(): ThemePalette {
  const tTok = (theme() || {}) as Record<string, Color | undefined>;
  const hs = typeof hostSettings === "function" ? (hostSettings() as Record<string, any> | null) : null;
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
    tTok.solid || "",
    tTok.solid_foreground || "",
    tTok.working || "",
    tTok.blocked || "",
    tTok.done || "",
  ].join("|");
  if (_paletteCacheKey === key && _paletteCacheObj) {
    return _paletteCacheObj;
  }

  let out: ThemePalette;
  if (isDark) {
    const accent: Color = tTok.accent || "#2563eb";
    out = {
      isDark: true,
      canvas: tTok.canvas || "#08090b",
      chrome: tTok.chrome || "#0e1016",
      surface: tTok.surface || "#08090b",
      background: tTok.background || "#08090b",
      popover: tTok.popover || "#141821",
      raised: tTok.raised || "#1a202d",
      hover: tTok.hover || "#212838",
      selected: tTok.selected || "#24314a",
      active: "#26334d",
      btnBg: "#1a202d",
      inputBg: "#1a202d",
      codeBg: "#08090b",
      scrim: "#020308a8",
      rimTop: "#ffffff20",
      floatEdge: "#ffffff18",
      shadowBacking: "#00000048",
      rowAlt: "#ffffff06",
      border: tTok.border || "#1c212c",
      borderSubtle: "#161a24",
      borderStrong: "#2d3548",
      focusBorder: "#3b82f6",
      input: tTok.input || "#1a202d",
      fg: tTok.foreground || "#f3f4f6",
      muted: tTok.muted || "#9ca3af",
      dim: tTok.dim || "#9aa3b2",
      accent,
      accentText: tTok.accent_text || "#60a5fa",
      accentFg: tTok.accent_foreground || "#ffffff",
      accentSurface: "#132035",
      accentBorder: "#27477a",
      solid: tTok.solid || "#f3f4f6",
      solidFg: tTok.solid_foreground || "#08090b",
      selRail: "#3b82f6",
      working: tTok.working || "#38bdf8",
      workingSurface: "#0c2231",
      workingBorder: "#1b4d6d",
      blocked: tTok.blocked || "#f59e0b",
      blockedSurface: "#291e08",
      blockedBorder: "#5e4312",
      done: tTok.done || "#34d399",
      doneSurface: "#0b261d",
      doneBorder: "#1b5943",
      diffAdd: "#4ade80",
      diffDel: "#f87171",
      error: "#f87171",
      errorFg: "#08090b",
      errorSurface: "#2e1215",
      errorBorder: "#6b2329",
      violet: "#c084fc",
      violetSurface: "#201638",
      indigo: "#939dfc",
      indigoSurface: "#191c3a",
      indigoSoft: "#111325",
      indigoBorder: "#363d7a",
      sleeping: "#9aa3b2",
      sleepingSurface: "#151923",
      switchKnob: "#f3f4f6",
      switchKnobOff: "#9ca3af",
    };
  } else {
    const accent: Color = tTok.accent || "#1d4ed8";
    out = {
      isDark: false,
      canvas: tTok.canvas || "#ffffff",
      chrome: tTok.chrome || "#f2f4f8",
      surface: tTok.surface || "#ffffff",
      background: tTok.background || "#ffffff",
      popover: tTok.popover || "#ffffff",
      raised: tTok.raised || "#e6eaf1",
      hover: tTok.hover || "#dde3ed",
      selected: tTok.selected || "#d5e2f7",
      active: "#ccdcf6",
      btnBg: "#e6eaf1",
      inputBg: "#e6eaf1",
      codeBg: "#f6f8fb",
      scrim: "#0f172a4a",
      rimTop: "#ffffffeb",
      floatEdge: "#0f172a1c",
      shadowBacking: "#0f172a14",
      rowAlt: "#0f172a06",
      border: tTok.border || "#dde2ec",
      borderSubtle: "#e6e9ef",
      borderStrong: "#c5cddc",
      focusBorder: "#1d4ed8",
      input: tTok.input || "#e6eaf1",
      fg: tTok.foreground || "#111827",
      muted: tTok.muted || "#4b5563",
      dim: tTok.dim || "#525965",
      accent,
      accentText: tTok.accent_text || accent,
      accentFg: tTok.accent_foreground || "#ffffff",
      accentSurface: "#dbeafe",
      accentBorder: "#93c5fd",
      solid: tTok.solid || "#111827",
      solidFg: tTok.solid_foreground || "#ffffff",
      selRail: "#1d4ed8",
      working: tTok.working || "#0369a1",
      workingSurface: "#e0f2fe",
      workingBorder: "#7dd3fc",
      blocked: tTok.blocked || "#92400e",
      blockedSurface: "#fef3c7",
      blockedBorder: "#fcd34d",
      done: tTok.done || "#065f46",
      doneSurface: "#dcfce7",
      doneBorder: "#86efac",
      diffAdd: "#166534",
      diffDel: "#b91c1c",
      error: "#b91c1c",
      errorFg: "#ffffff",
      errorSurface: "#fee2e2",
      errorBorder: "#fca5a5",
      violet: "#7e22ce",
      violetSurface: "#ede9fe",
      indigo: "#4338ca",
      indigoSurface: "#e0e7ff",
      indigoSoft: "#eef2ff",
      indigoBorder: "#a5b4fc",
      sleeping: "#525965",
      sleepingSurface: "#eaecf0",
      switchKnob: "#ffffff",
      switchKnobOff: "#525965",
    };
  }

  _paletteCacheKey = key;
  _paletteCacheObj = out;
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
    align = "left",
    flex = true,
    maxW = null,
    childEl = null,
  }: {
    size?: number;
    color?: Color | null;
    weight?: string | null;
    fontWeight?: string | null;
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
// Shared Variation C (Monotone Step Bleed) & Shadow Primitives
// ---------------------------------------------------------------------------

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
    onClick,
    onMouseDown = null,
    activeColor = null,
    size = UI.iconBtn,
    iconSize = UI.icon,
    quiet = false,
    disabled = false,
  }: {
    id?: string | null;
    icon: string;
    tip?: string;
    active?: boolean;
    bordered?: boolean;
    flush?: boolean;
    bg?: Color | null;
    onClick?: (ev: ClickEvent, cx: Context) => void;
    onMouseDown?: ((ev: MouseButtonEvent, cx: Context) => void) | null;
    activeColor?: Color | null;
    size?: number;
    iconSize?: number;
    quiet?: boolean;
    disabled?: boolean;
  }
): Element {
  const fg = active ? activeColor || c.fg : c.muted;
  const idleBg: Color = bg || (active ? c.selected : bordered ? c.btnBg : "#00000000");
  let el = div()
    .flex_none()
    .rounded(0)
    .bg(idleBg)
    .opacity(quiet && !active ? 0.72 : 1)
    .flex()
    .items_center()
    .justify_center()
    .cursor_pointer()
    .hover((sh) => sh.bg(active ? c.selected : c.hover).opacity(1))
    .on_mouse_down("left", (ev, cx) => {
      cx.stop_propagation();
      onMouseDown?.(ev, cx);
    })
    .on_click((ev, cx) => {
      cx?.stop_propagation?.();
      onClick?.(ev, cx);
    })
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
  }: {
    id?: string | null;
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
  }
): Element {
  const h = size === "xs" ? UI.btnSmH : UI.btnH;
  const px = flush ? 12 : size === "xs" ? 9 : 11;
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

  let el = h_flex().flex_none().px(px).rounded(0).bg(bg).gap(5).items_center().justify_center();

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
        onMouseDown?.(ev, cx);
      })
      .on_click((ev, cx) => {
        cx?.stop_propagation?.();
        onClick?.(ev, cx);
      });
  } else {
    el = el.opacity(0.55);
  }

  if (icon)
    el = el.child(
      svg(I(icon))
        .w(size === "xs" ? UI.iconSm : 14)
        .h(size === "xs" ? UI.iconSm : 14)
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
  if (onHover) row = row.on_hover(onHover);
  if (onClick && id) {
    row = row.on_click(onClick).on_mouse_down("left", (_e, cx) => cx.stop_propagation());
  }
  if (onRightClick && id) {
    row = row.on_mouse_down("right", (e, c2) => {
      c2?.stop_propagation?.();
      onRightClick(e, c2);
    });
  }

  if (railW > 0) row = row.child(div().w(railW).flex_none().self_stretch().bg(railColor));
  return row.child(content);
}

export function zedPill(
  c: ThemePalette,
  {
    id = null,
    label,
    tone = "neutral",
    dot = false,
    pulseDot = false,
    icon = null,
    spin = false,
    onClick = null,
    tooltip = null,
  }: {
    id?: string | null;
    label: string;
    tone?: "neutral" | "done" | "working" | "blocked" | "indigo" | "error" | "accent" | "violet" | string;
    dot?: boolean;
    pulseDot?: boolean;
    icon?: string | null;
    spin?: boolean;
    onClick?: ((ev: ClickEvent, cx: Context) => void) | null;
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
  let el = h_flex().flex_none().h(22).px(7).rounded(3).bg(toneStyle.bg).items_center().gap(4);
  if (id) el = el.id(id);
  if (tooltip && id) el = el.tooltip(tooltip);
  if (onClick && id) {
    el = el
      .cursor_pointer()
      .hover((sh) => sh.opacity(0.88))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(onClick);
  }
  if (dot) {
    let dotEl = div().w(5).h(5).rounded_full().bg(toneStyle.fg);
    if (pulseDot) dotEl = dotEl.loop("opacity", { from: 0.4, to: 1, period: 1150 });
    el = el.child(dotEl);
  }
  if (icon) {
    let iconEl = svg(I(icon)).w(12).h(12).flex_none().text_color(toneStyle.fg);
    if (spin) iconEl = iconEl.spin(900);
    el = el.child(iconEl);
  }
  return el.child(div().text_size(UI.fsSub).font_medium().text_color(toneStyle.fg).child(label));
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
    rightEl = null,
    onClose = null,
    closeId = "dlg-close",
  }: {
    icon?: string | null;
    iconColor?: Color | null;
    title: string;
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
    .bg(c.chrome)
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
        .child(flexTruncateText(title || "", { size: UI.fsTitle, color: c.fg, fontWeight: "semibold" }))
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
              bg: c.raised,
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
    .bg(c.chrome)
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
    radius = 8,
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
    .child(div().absolute().top(0).left(0).right(0).h(1).bg(c.rimTop));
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
    child: Element;
  }
): Element {
  return div()
    .id(`${id}-wrap`)
    .relative()
    .size_full()
    .flex()
    .items_center()
    .justify_center()
    .p(24)
    .when(Boolean(focusHandle), (el) => el.track_focus(focusHandle!))
    .when(Boolean(onKeyDown), (el) => el.on_key_down(onKeyDown!))
    .child(
      div()
        .id(`${id}-scrim`)
        .absolute()
        .inset_0()
        .bg(c.scrim)
        .on_mouse_down("left", (_e, cx) => {
          cx.stop_propagation();
          if (!modal && onClose) onClose(cx);
        })
    )
    .child(zedFloatCard(c, { id, width, height, maxW: "96%", maxH, radius: 8, bg: c.popover, stopProp: true, child }));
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
    child,
  }: {
    id?: string;
    width?: number | null;
    focusHandle?: FocusHandle | null;
    onKeyDown?: ((ev: KeyEvent, cx: Context) => void) | null;
    onEscape?: ((cx: Context) => void) | null;
    child: Element;
  }
): Element {
  let el = div().id(id).bg(c.popover);
  el = width != null ? el.w(width) : el.w_full();
  return el
    .when(Boolean(onEscape), (x) =>
      x.key_context("KeepPopup").on_action("keep_popup_escape", (_ev, c2) => onEscape!(c2))
    )
    .when(Boolean(focusHandle), (x) => x.track_focus(focusHandle!))
    .when(Boolean(onKeyDown), (x) => x.on_key_down(onKeyDown!))
    .child(child);
}

export function zedSwitch(
  c: ThemePalette,
  id: string,
  checked: boolean,
  onClick: (ev: ClickEvent, cx: Context) => void
): Element {
  return div()
    .id(id)
    .relative()
    .flex_none()
    .w(40)
    .h(22)
    .rounded_full()
    .bg(checked ? c.accent : c.raised)
    .cursor_pointer()
    .hover((sh) => sh.opacity(0.9))
    .on_click(onClick)
    .child(
      div()
        .id(`${id}-knob`)
        .absolute()
        .top(3)
        .left(checked ? 21 : 3)
        .w(16)
        .h(16)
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
  { flush = false, h = 32 }: { flush?: boolean; h?: number } = {}
): Element {
  let box = h_flex().flex_none().rounded(0).bg(c.raised).overflow_hidden().items_stretch();
  box = flush ? box.h_full() : box.h(h);
  return box.children(
    options.map((opt) => {
      const on = opt.value === value;
      const cell = div()
        .id(`${idPrefix}-${opt.value}`)
        .h_full()
        .px(12)
        .bg(on ? c.selected : "#00000000")
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .text_size(UI.fsControl)
        .text_color(on ? c.fg : c.muted)
        .hover((sh) => {
          if (!on) sh.bg(c.hover).text_color(c.fg);
        })
        .on_click((_e, c2) => onSelect(opt.value, c2))
        .child(opt.label);
      return on ? cell.font_semibold() : cell.font_medium();
    })
  );
}

export function zedStepper(
  c: ThemePalette,
  idPrefix: string,
  label: string,
  onMinus: (ev: ClickEvent, cx: Context) => void,
  onPlus: (ev: ClickEvent, cx: Context) => void,
  valueW = 84
): Element {
  return h_flex()
    .flex_none()
    .h(32)
    .rounded(0)
    .bg(c.raised)
    .overflow_hidden()
    .child(
      div()
        .id(`${idPrefix}-minus`)
        .w(32)
        .h_full()
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .text_size(UI.fsBody)
        .text_color(c.muted)
        .hover((sh) => sh.bg(c.hover).text_color(c.fg))
        .on_click(onMinus)
        .child("−")
    )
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
    .child(
      div()
        .id(`${idPrefix}-plus`)
        .w(32)
        .h_full()
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .text_size(UI.fsBody)
        .text_color(c.muted)
        .hover((sh) => sh.bg(c.hover).text_color(c.fg))
        .on_click(onPlus)
        .child("+")
    );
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
  flightMs: 460,
  flightResizeMs: 240,
  flightFadeMs: 140,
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
 * - Changing container (top list ↔ shelf, shelf ↔ shelf), or becoming shown or hidden inside
 *   one (a collapsed section): `glide` when the user moved the thread within
 *   `userMoveWindowMs` toward one of the sections that action leads to, the thread's live
 *   status did not change across the move (a status change means the agent moved it, even
 *   when it reached the same render as the action), and both ends have measured positions;
 *   otherwise `land`.
 * - Changing section inside one container: `tint` (the existing spring moves the row).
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
    if (from.container !== to.container || from.hidden !== to.hidden) {
      if (from.hidden && to.hidden) continue;
      const mark = userMoves?.[tabId];
      const byUser =
        !!mark &&
        now >= mark.at &&
        now - mark.at <= SIDEBAR_MOTION.userMoveWindowMs &&
        mark.secs.includes(to.sec) &&
        (!mark.from || mark.from.includes(from.sec)) &&
        from.status === to.status &&
        !from.unmeasured &&
        !to.unmeasured;
      plans.push({ tabId, kind: byUser ? "glide" : "land", from, to, dir: to.absY >= from.absY ? 1 : -1 });
    } else if (from.sec !== to.sec && !to.hidden && !from.hidden) {
      plans.push({ tabId, kind: "tint", from, to, dir: to.y >= from.y ? 1 : -1 });
    }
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
