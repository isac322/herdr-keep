// Shared UI kit, palette tokens, layout helpers, and View lifecycle primitives for all keep-* mods.
// Authoritative copy: src/keep_ui.js (synced into each mods/keep-* folder by scripts/install.py).

import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import {
  settings as hostSettings,
  theme,
  shared,
  checking,
} from "herdr";
import { normalizeLocale, translate } from "./keep_i18n.js";
import { scheduleSafeTimer, setDefaultTimerProvider, registerLiveTimerResolver } from "./keep_client.js";

export function I(name) {
  const s = String(name || "");
  return /\.[a-z0-9]+$/i.test(s) ? `mods/keep-sidebar/icons/${s}` : `mods/keep-sidebar/icons/${s}.svg`;
}

export function hostUiFontSize() {
  const v = Number(hostSettings?.()?.ui_font_size);
  return Number.isFinite(v) && v >= 9 && v <= 24 ? v : 13;
}

export function hostCodeFont() {
  const hs = typeof hostSettings === "function" ? hostSettings() : null;
  const v = Number(hs?.font_size);
  return {
    family: hs?.font_family || null,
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

export function getHerdrHostLanguage() {
  const hs = typeof hostSettings === "function" ? hostSettings() : null;
  const fromHost = normalizeLocale(hs?.language || hs?.locale || hs?.ui_language);
  if (fromHost) return fromHost;
  return normalizeLocale(shared("keep.herdrLanguage"));
}

export function getLanguageSetting() {
  const lang = shared("keep.settings")?.language;
  return lang === "en" || lang === "ko" ? lang : "system";
}

export function getActiveLocale() {
  const pref = getLanguageSetting();
  if (pref === "en" || pref === "ko") return pref;
  return getHerdrHostLanguage() || normalizeLocale(shared("keep.systemLocale")) || "en";
}

export function t(key, vars = null) {
  return translate(getActiveLocale(), key, vars);
}

// ---------------------------------------------------------------------------
// Timer Context Binding & Managed View Scope
// ---------------------------------------------------------------------------

let _syncTimerProvider = null;
const _modTimerEntries = [];
const _timerDisposeHooks = new Set();
const _timerMountHooks = new Set();

registerLiveTimerResolver(() => {
  const live = [];
  if (_syncTimerProvider && (typeof _syncTimerProvider.after === "function" || typeof _syncTimerProvider.sleep === "function")) {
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

export function registerTimerDisposeHook(fn) {
  if (typeof fn === "function") {
    _timerDisposeHooks.add(fn);
  }
  return () => _timerDisposeHooks.delete(fn);
}

export function registerTimerMountHook(fn) {
  if (typeof fn === "function") {
    _timerMountHooks.add(fn);
  }
  return () => _timerMountHooks.delete(fn);
}

export function makeTimerProviderFromCx(cx) {
  if (!cx) return null;
  const hasSleep = typeof cx.sleep === "function";
  const hasAfter = typeof cx.timer?.after === "function";
  if (!hasSleep && !hasAfter) return null;
  return {
    sleep: hasSleep ? (ms) => cx.sleep(ms) : null,
    after: hasAfter ? (ms, cb) => cx.timer.after(ms, cb) : null,
  };
}

export function syncDefaultTimerProvider() {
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

export function setSyncTimerProviderFromCx(cx) {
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

export function clearSyncTimerProvider() {
  _syncTimerProvider = null;
  syncDefaultTimerProvider();
}

export function hasActiveModTimerEntries() {
  return _modTimerEntries.some((e) => !e?.disposed);
}

/**
 * Binds a GPUI mod view context so KeepClient timers work without global setTimeout.
 */
export function bindModTimerContext(cx) {
  if ((typeof checking === "function" && checking()) || !cx) {
    return () => {};
  }
  const entry = {
    disposed: false,
    provider: null,
  };
  const baseProv = makeTimerProviderFromCx(cx);
  if (baseProv) {
    entry.provider = {
      sleep: baseProv.sleep
        ? (ms) => (entry.disposed ? Promise.reject(new Error("View timer disposed")) : baseProv.sleep(ms))
        : null,
      after: baseProv.after
        ? (ms, cb) => (entry.disposed ? null : baseProv.after(ms, cb))
        : null,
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

  if (typeof cx.spawn === "function" && !entry.provider?.sleep) {
    try {
      cx.spawn(async (cAsync) => {
        if (entry.disposed) return;
        const asyncProv = makeTimerProviderFromCx(cAsync);
        if (asyncProv) {
          entry.provider = {
            sleep: asyncProv.sleep
              ? (ms) => {
                  if (entry.disposed) return Promise.reject(new Error("View timer disposed"));
                  return asyncProv.sleep(ms);
                }
              : null,
            after: asyncProv.after || entry.provider?.after || null,
            isDisposed: () => entry.disposed,
          };
          syncDefaultTimerProvider();
        }
      });
    } catch {}
  }

  return () => {
    entry.disposed = true;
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
export function createViewScope(view, cx) {
  if (view && typeof view === "object") {
    view._closed = false;
  }
  const cleanups = new Set();
  const unbindTimers = bindModTimerContext(cx);
  let closed = false;
  let gen = 0;

  const scope = {
    get closed() {
      return closed || Boolean(view?._closed);
    },
    get cleanupCount() {
      return cleanups.size;
    },
    track(fn) {
      if (typeof fn === "function") cleanups.add(fn);
      return fn;
    },
    spawn(fn, onError = null) {
      if (scope.closed || !cx || typeof cx.spawn !== "function") return null;
      return cx.spawn(async (cAsync) => {
        if (scope.closed) return;
        try {
          await fn(cAsync, () => scope.closed);
        } catch (err) {
          if (!scope.closed && typeof onError === "function") {
            try {
              onError(err, cAsync);
            } catch {}
          }
        } finally {
          if (!scope.closed) {
            try {
              cAsync?.notify?.();
            } catch {}
          }
        }
      });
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
        targetCx?.notify?.();
      } catch {}
    },
    close() {
      if (closed) return;
      closed = true;
      gen++;
      if (view && typeof view === "object") {
        view._closed = true;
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
export class AsyncLoader {
  constructor(opts = {}) {
    this._view = opts.view || null;
    this._onUpdate = typeof opts.onUpdate === "function" ? opts.onUpdate : null;
    this._fields = opts.fields || (this._view ? {
      loading: "loading",
      loadingMore: "loadingMore",
      showLoading: "showLoading",
      error: "error",
    } : null);
    this._gen = 0;
    this._cancelDelay = null;
    this.loading = false;
    this.loadingMore = false;
    this.showLoading = false;
    this.error = null;
  }

  _sync(cx = null) {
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

  cancel() {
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

  isStale(gen) {
    return this._gen !== gen || Boolean(this._view?._closed);
  }

  async run(fn, { cx = null, showLoadingDelayMs = 0, keepErrorUntilSettled = false } = {}) {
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
      this.error = val && typeof val === "object" && val.error ? String(val.error) : null;
      this._sync(cx);
      return { stale: false, value: val };
    } catch (err) {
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

  async runAppend(fn, { cx = null } = {}) {
    if (this.loading || this.loadingMore) return { skipped: true };
    const gen = this._gen;
    this.loadingMore = true;
    this.error = null;
    this._sync(cx);
    try {
      const val = await fn(() => this.isStale(gen));
      if (this.isStale(gen)) return { stale: true, value: val };
      this.loadingMore = false;
      this.error = val && typeof val === "object" && val.error ? String(val.error) : null;
      this._sync(cx);
      return { stale: false, value: val };
    } catch (err) {
      if (this.isStale(gen)) return { stale: true, error: err };
      this.loadingMore = false;
      this.error = err?.message || String(err || "Error");
      this._sync(cx);
      return { stale: false, error: err };
    }
  }
}

export function normalizeKey(ev) {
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

const _inputFocusState = new WeakMap();

/**
 * Tracks live InputState focus via gpui-base focus/blur events since
 * gpui-kit InputState exposes no is_focused()/focused() method.
 */
export function trackInputFocus(input, { initialFocused = false, onFocus = null, onBlur = null } = {}) {
  if (!input || typeof input !== "object") return input;
  if (!_inputFocusState.has(input)) {
    _inputFocusState.set(input, Boolean(initialFocused));
    if (typeof input.on === "function") {
      try {
        input.on("focus", (ev, cx) => {
          _inputFocusState.set(input, true);
          onFocus?.(ev, cx);
        });
      } catch {}
      try {
        input.on("blur", (ev, cx) => {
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

export function setInputFocusTracked(input, focused) {
  if (!input || typeof input !== "object") return false;
  const val = Boolean(focused);
  _inputFocusState.set(input, val);
  return val;
}

export function isInputFocused(input, cx = null) {
  if (!input || typeof input !== "object") return false;
  if (_inputFocusState.has(input)) return Boolean(_inputFocusState.get(input));
  try {
    if (typeof input.is_focused === "function" && input.is_focused(cx)) return true;
    if (typeof input.focused === "function" && input.focused(cx)) return true;
  } catch {}
  return false;
}

export function anyInputFocused(inputs, cx = null) {
  if (!Array.isArray(inputs)) return false;
  for (const inp of inputs) {
    if (isInputFocused(inp, cx)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Palette & Theme Tokens (WCAG AA >= 4.5:1 Verified)
// ---------------------------------------------------------------------------

function isHexDark(hex) {
  if (typeof hex !== "string") return true;
  const h = hex.replace("#", "");
  if (h.length < 6) return true;
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return true;
  return (0.299 * r + 0.587 * g + 0.114 * b) < 128;
}

let _paletteCacheKey = "";
let _paletteCacheObj = null;

export function C() {
  const tTok = theme() || {};
  const hs = typeof hostSettings === "function" ? hostSettings() : null;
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

  let out;
  if (isDark) {
    const accent = tTok.accent || "#2563eb";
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
    const accent = tTok.accent || "#1d4ed8";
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
  text,
  { size = UI.fsBody, color = null, weight = null, fontWeight = null, align = "left", flex = true, maxW = null, childEl = null } = {}
) {
  const effWeight = fontWeight || weight;
  let inner = childEl || div().text_size(size).truncate().child(String(text ?? ""));
  if (!childEl && color) inner = inner.text_color(color);
  if (!childEl && effWeight === "semibold") inner = inner.font_semibold();
  else if (!childEl && effWeight === "medium") inner = inner.font_medium();
  if (!childEl && align === "right") inner = inner.text_right();
  let wrap = flex ? div().flex_1().min_w(0).overflow_hidden() : div().min_w(0).overflow_hidden();
  if (maxW != null) wrap = wrap.max_w(maxW);
  if (align === "right") wrap = wrap.flex().justify_end();
  return wrap.child(inner);
}

export function flexRowClipped({ id = null, gap = 6, itemsCenter = true, px = null, py = null, bg = null, h = null, children = [] } = {}) {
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
  c,
  { id, icon, tip = "", active = false, bordered = false, flush = false, bg = null, onClick, onMouseDown = null, activeColor = null, size = UI.iconBtn, iconSize = UI.icon, quiet = false }
) {
  const fg = active ? activeColor || c.fg : c.muted;
  const idleBg = bg || (active ? c.selected : bordered ? c.btnBg : "#00000000");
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
  c,
  { id, label, icon = null, kbd = null, variant = "default", size = "sm", flush = false, minW = null, onClick, onMouseDown = null, tooltip = null, disabled = false }
) {
  const h = size === "xs" ? UI.btnSmH : UI.btnH;
  const px = flush ? 12 : size === "xs" ? 9 : 11;
  let bg = c.raised;
  let fg = c.fg;
  let hovBg = c.hover;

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

  let el = h_flex()
    .flex_none()
    .px(px)
    .rounded(0)
    .bg(bg)
    .gap(5)
    .items_center()
    .justify_center();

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

  if (icon) el = el.child(svg(I(icon)).w(size === "xs" ? UI.iconSm : 14).h(size === "xs" ? UI.iconSm : 14).text_color(fg));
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
  c,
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
  }
) {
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
  if (borderTopColor || borderBottomColor) row = row.border_color(borderTopColor || borderBottomColor);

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

export function zedPill(c, { id = null, label, tone = "neutral", dot = false, pulseDot = false, icon = null, spin = false, onClick = null, tooltip = null }) {
  const tones = {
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

export function zedKbd(c, text) {
  return div().flex_none().text_size(UI.fsMeta).text_color(c.dim).child(text);
}

export function zedColHead(c, leftLabel, rightEl = null, borderTop = false) {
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

export function zedDlgHead(c, { icon = null, iconColor = null, title, rightEl = null, onClose = null, closeId = "dlg-close" }) {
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
        .when(Boolean(icon), (el) => el.child(svg(I(icon)).w(UI.icon).h(UI.icon).flex_none().text_color(iconColor || c.muted)))
        .child(flexTruncateText(title || "", { size: UI.fsTitle, color: c.fg, fontWeight: "semibold" }))
    )
    .child(
      h_flex()
        .flex_none()
        .h_full()
        .gap(0)
        .items_stretch()
        .when(Boolean(rightEl), (el) => el.child(h_flex().h_full().items_center().child(rightEl)))
        .when(Boolean(onClose), (el) =>
          el.child(zedIconBtn(c, { id: closeId, icon: "x", tip: t("common.close"), size: UI.dlgHeadH, iconSize: 14, flush: true, bg: c.raised, onClick: onClose }))
        )
    );
}

export function zedDlgFoot(c, { leftEl = null, rightEl = null }) {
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
    .child(div().flex_1().min_w(0).flex().items_center().when(Boolean(leftEl), (el) => el.child(leftEl)))
    .when(Boolean(rightEl), (el) => el.child(h_flex().flex_none().h_full().gap(0).items_stretch().child(rightEl)));
}

/**
 * Multi-layer unclipped elevation shadow card: NEVER places overflow_hidden on the same div as shadow_*.
 */
export function zedFloatCard(c, { id = null, width = null, height = null, maxW = null, maxH = null, radius = 8, bg = null, elevation = "dialog", stopProp = true, child }) {
  const fill = (el) => (height != null ? el.size_full() : el.w_full());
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

export function zedDialogFrame(c, { id = "dlg-frame", width = 560, height = null, maxH = "92%", modal = false, onClose = null, focusHandle = null, onKeyDown = null, child }) {
  return div()
    .id(`${id}-wrap`)
    .relative()
    .size_full()
    .flex()
    .items_center()
    .justify_center()
    .p(24)
    .when(Boolean(focusHandle), (el) => el.track_focus(focusHandle))
    .when(Boolean(onKeyDown), (el) => el.on_key_down(onKeyDown))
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

export function bindPopupEscapeKey(cx) {
  try {
    cx?.bind_keys?.([{ keystroke: "escape", action: "keep_popup_escape", context: "KeepPopup" }]);
  } catch {}
}

export function zedPopupFrame(c, { id = "popup-frame", width = null, focusHandle = null, onKeyDown = null, onEscape = null, child }) {
  let el = div().id(id).bg(c.popover);
  el = width != null ? el.w(width) : el.w_full();
  return el
    .when(Boolean(onEscape), (x) =>
      x.key_context("KeepPopup").on_action("keep_popup_escape", (_ev, c2) => onEscape(c2))
    )
    .when(Boolean(focusHandle), (x) => x.track_focus(focusHandle))
    .when(Boolean(onKeyDown), (x) => x.on_key_down(onKeyDown))
    .child(child);
}

export function zedSwitch(c, id, checked, onClick) {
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

export function zedSeg(c, idPrefix, options, value, onSelect, { flush = false, h = 32 } = {}) {
  let box = h_flex()
    .flex_none()
    .rounded(0)
    .bg(c.raised)
    .overflow_hidden()
    .items_stretch();
  box = flush ? box.h_full() : box.h(h);
  return box.children(
    options.map((opt) => {
      const on = opt.value === value;
      let cell = div()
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

export function zedStepper(c, idPrefix, label, onMinus, onPlus, valueW = 84) {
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
    .child(div().w(valueW).text_size(UI.fsControl).font_medium().text_color(c.fg).flex().items_center().justify_center().child(label))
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
