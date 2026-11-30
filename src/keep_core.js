// Canonical Herdr Keep engine shared by all Herdr keep-* mods.
// Authoritative copy: src/keep_core.js (synced into each mods/keep-* folder by scripts/install.py).

import { div, svg, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import * as fs from "fs/promises";
import { MESSAGES, SUPPORTED_LOCALES, normalizeLocale, translate } from "./keep_i18n.js";
import { KeepClient, KeepClientError, scheduleSafeTimer, setDefaultTimerProvider, CLIENT_SCHEMA_VERSION, CLIENT_RELEASE_VERSION } from "./keep_client.js";

export { CLIENT_SCHEMA_VERSION, CLIENT_RELEASE_VERSION };
import {
  spaces,
  panes,
  agents,
  terminals,
  focused,
  machines,
  layout,
  theme,
  settings as hostSettings,
  window as hostWindow,
  keys as hostKeys,
  knownAgents,
  run,
  openOverlay,
  closeOverlay,
  notify,
  exec,
  hc,
  readTextFile,
  writeTextFile,
  home,
  appHome,
  shared,
  setShared,
  setWindowTitle,
  setBadge,
  checking,
} from "herdr";

export function getClaudePluginDir() {
  return `${appHome().replace(/[\\/]+$/, "")}/agent-hooks/claude-plugin`;
}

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

export function isMacPlatform() {
  return (hostWindow()?.platform || "macos") === "macos";
}

export function titlebarLeftPadding() {
  const w = hostWindow();
  const root = layout();
  const lights = root?.traffic_lights || root?.root?.traffic_lights;
  if (w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && Array.isArray(lights)) {
    const zoom = Number(hostSettings()?.zoom) || 1;
    return Math.max(8, Math.round((lights[0] + 64) / zoom));
  }
  return 8;
}

export function formatStroke(stroke, mac = isMacPlatform()) {
  const s = String(stroke || "").trim();
  if (!s) return "";
  const names = mac
    ? { ctrl: "⌃", alt: "⌥", shift: "⇧", cmd: "⌘", fn: "fn" }
    : { ctrl: "Ctrl", alt: "Alt", shift: "Shift", cmd: "Super", fn: "Fn" };
  const alias = { secondary: mac ? "cmd" : "ctrl", super: "cmd", win: "cmd" };
  return s
    .split(/\s+/)
    .map((part) => {
      const tokens = part.split("-");
      let key = tokens.pop();
      if (key === "") {
        key = "-";
        tokens.pop();
      }
      const held = new Set(tokens.map((m) => alias[m.toLowerCase()] ?? m.toLowerCase()));
      if (/^[A-Z]$/.test(key)) held.add("shift");
      let label = key;
      if (key === "enter") label = mac ? "↵" : "Enter";
      else if (key === "escape") label = "Esc";
      else if (key.length === 1) label = key.toUpperCase();
      else label = key[0].toUpperCase() + key.slice(1).toLowerCase();
      return [...Object.keys(names).filter((m) => held.has(m)).map((m) => names[m]), label].join(mac ? "" : "+");
    })
    .join(" ");
}

export function formatShortcut(action, fallback = "") {
  const mac = isMacPlatform();
  const list = typeof hostKeys === "function" ? hostKeys() || [] : [];
  const binding =
    list.find((b) => b.section === "layout:keep" && b.action === action) ||
    list.find((b) => b.section === "global" && b.action === action);
  const stroke = binding?.keys?.trim() || fallback;
  return stroke ? formatStroke(stroke, mac) : "";
}

export function buildShortcutMap() {
  const mac = isMacPlatform();
  const list = typeof hostKeys === "function" ? hostKeys() || [] : [];
  const byAction = new Map();
  for (const b of list) {
    if (!b?.action || !b?.keys) continue;
    if (b.section === "layout:keep") {
      byAction.set(b.action, formatStroke(b.keys, mac));
    } else if (b.section === "global" && !byAction.has(b.action)) {
      byAction.set(b.action, formatStroke(b.keys, mac));
    }
  }
  return (action, fallback = "") => byAction.get(action) || (fallback ? formatStroke(fallback, mac) : "");
}

export function primaryEnterHint() {
  return isMacPlatform() ? "⌘↵" : "Ctrl+↵";
}

export function popupAnchor(bounds, popupW = 260, align = "left", gutter = 0, topGutter = gutter) {
  if (!bounds || typeof bounds.x !== "number" || typeof bounds.y !== "number") return undefined;
  const rawX =
    align === "right"
      ? Math.max(8, Math.round(bounds.x + (bounds.width || 0) - popupW))
      : Math.max(8, Math.round(bounds.x));
  const rawY = Math.max(8, Math.round(bounds.y + (bounds.height || 0) + 4));
  if (!gutter && !topGutter) return { x: rawX, y: rawY };
  return {
    x: Math.max(4, Math.round(rawX - gutter)),
    y: Math.max(4, Math.round(rawY - topGutter)),
  };
}

export function openExternalUrl(url, cx = null) {
  const u = String(url || "").trim();
  if (!u) return;
  if (typeof cx?.open_url === "function") {
    cx.open_url(u);
    return;
  }
  const plat = hostWindow()?.platform || "macos";
  if (plat === "macos") exec("open", [u]).catch(() => {});
  else if (plat === "windows") exec("cmd", ["/c", "start", "", u]).catch(() => {});
  else exec("xdg-open", [u]).catch(() => {});
}

function encodeUtf8BytesFallback(str) {
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    let cp = str.charCodeAt(i);
    if (cp < 0x80) {
      bytes.push(cp);
    } else if (cp < 0x800) {
      bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + (((cp - 0xd800) << 10) | (next - 0xdc00));
        i++;
        bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      } else {
        bytes.push(0xef, 0xbf, 0xbd);
      }
    } else if (cp >= 0xd800 && cp <= 0xdfff) {
      bytes.push(0xef, 0xbf, 0xbd);
    } else {
      bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    }
  }
  return new Uint8Array(bytes);
}

function utf8ToBase64(str) {
  const s = String(str ?? "");
  const bytes = typeof TextEncoder === "function" ? new TextEncoder().encode(s) : encodeUtf8BytesFallback(s);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  if (typeof btoa === "function") return btoa(bin);
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const trip = (a << 16) | (b << 8) | c;
    out += chars[(trip >> 18) & 63];
    out += chars[(trip >> 12) & 63];
    out += i + 1 < bytes.length ? chars[(trip >> 6) & 63] : "=";
    out += i + 2 < bytes.length ? chars[trip & 63] : "=";
  }
  return out;
}

export function copyToClipboard(text, cx = null) {
  const val = String(text ?? "");
  if (typeof cx?.write_to_clipboard === "function") {
    cx.write_to_clipboard(val);
    return;
  }
  const plat = hostWindow()?.platform || "macos";
  if (plat === "macos") {
    exec("sh", ["-c", 'printf %s "$1" | pbcopy', "sh", val]).catch(() => {});
  } else if (plat === "windows") {
    const b64 = utf8ToBase64(val);
    exec("powershell", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "param($b) Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b)))",
      b64,
    ]).catch(() => {});
  } else {
    exec("sh", ["-c", 'if command -v wl-copy >/dev/null 2>&1; then printf %s "$1" | wl-copy; elif command -v xclip >/dev/null 2>&1; then printf %s "$1" | xclip -selection clipboard; elif command -v xsel >/dev/null 2>&1; then printf %s "$1" | xsel --clipboard --input; fi', "sh", val]).catch(() => {});
  }
}

export const AGENT_DEFS = {
  agy: { id: "agy", name: "Antigravity", icon: I("harness-antigravity.png"), tint: false, color: "#60a5fa" },
  claude: { id: "claude", name: "Claude Code", icon: I("harness-claude"), tint: true, color: "#d97757" },
  codex: { id: "codex", name: "Codex", icon: I("harness-codex"), tint: true, color: null },
  omp: { id: "omp", name: "oh-my-pi", icon: I("harness-omp.png"), tint: false, color: "#9b4dff" },
  omo: { id: "omo", name: "OmO", icon: I("omo-native"), tint: true, color: null },
};

// =========================================================================
// Regular Dialog vs Alert Dialog Openers & Anchored Popup Toggle Machine
// =========================================================================

export function isNewThreadDraftOpen() {
  return false;
}

export function closeNewThreadDraft(overlayId = null) {
  if (overlayId) closeOverlay(overlayId);
}

export function openNewThreadDialog(props = {}) {
  closeActivePopup("action");
  return openOverlay({
    mod: "keep-new-thread",
    kind: "dialog",
    frame: "none",
    width: 1,
    height: 1,
    props,
  });
}

export const openNewThreadDraft = openNewThreadDialog;

export function openNewProjectDialog(props = {}) {
  return openOverlay({
    mod: "keep-new-project",
    kind: "dialog",
    frame: "none",
    width: 1,
    height: 1,
    props,
  });
}

export function openSettingsDialog(props = {}) {
  return openOverlay({
    mod: "keep-settings",
    kind: "dialog",
    frame: "none",
    width: 1,
    height: 1,
    props,
  });
}

export function openPrsDialog(props = {}) {
  return openOverlay({
    mod: "keep-prs",
    kind: "dialog",
    frame: "none",
    width: 1,
    height: 1,
    props,
  });
}

export function openConfirmDialog(props = {}) {
  return openOverlay({
    mod: "keep-confirm",
    kind: "dialog",
    frame: "none",
    modal: true,
    width: 1,
    height: 1,
    props,
  });
}

const POPUP_DISMISS_GUARD_MS = 280;

export function captureAnchorBounds(ev) {
  return ev?.bounds || (ev?.position ? { x: ev.position.x, y: ev.position.y, width: 0, height: 0 } : null);
}

export function markPopupOpened(triggerId, overlayId = null) {
  if (!triggerId) return;
  setShared("keep.activePopup", {
    triggerId,
    overlayId: overlayId || null,
    open: true,
    reason: null,
    openedAt: Date.now(),
    closedAt: 0,
  });
}

export function markPopupClosed(triggerId, overlayId = null, reason = "dismiss") {
  const cur = shared("keep.activePopup");
  if (!cur || !cur.open) return;
  if (triggerId && cur.triggerId && cur.triggerId !== triggerId) return;
  if (overlayId && cur.overlayId && cur.overlayId !== overlayId) return;
  setShared("keep.activePopup", {
    ...cur,
    open: false,
    reason,
    closedAt: Date.now(),
  });
}

export function closePopupAction(popupProps) {
  markPopupClosed(popupProps?.triggerId, popupProps?.overlay, "action");
  if (popupProps?.overlay) closeOverlay(popupProps.overlay);
}

export function closeActivePopup(reason = "toggle") {
  const cur = shared("keep.activePopup");
  if (!cur?.open) return false;
  markPopupClosed(cur.triggerId, cur.overlayId, reason);
  if (cur.overlayId) closeOverlay(cur.overlayId);
  return true;
}

export function capturePopupTriggerPress(triggerId, ev) {
  const bounds = captureAnchorBounds(ev);
  const cur = shared("keep.activePopup");
  const now = Date.now();
  if (cur?.open && cur.triggerId === triggerId) {
    closeActivePopup("toggle");
    return { bounds, suppressOpen: true };
  }
  if (cur && !cur.open && cur.triggerId === triggerId && cur.reason === "dismiss" && now - (cur.closedAt || 0) < POPUP_DISMISS_GUARD_MS) {
    setShared("keep.activePopup", { ...cur, reason: "toggle" });
    return { bounds, suppressOpen: true };
  }
  if (cur?.open && cur.triggerId !== triggerId) {
    closeActivePopup("switch");
  }
  return { bounds, suppressOpen: false };
}

export function toggleAnchoredPopup({ triggerId, pressState = null, mod, width = 280, align = "left", props = {} }) {
  const cur = shared("keep.activePopup");
  const now = Date.now();
  if (pressState?.suppressOpen) {
    return false;
  }
  if (cur?.open && cur.triggerId === triggerId) {
    closeActivePopup("toggle");
    return false;
  }
  if (cur && !cur.open && cur.triggerId === triggerId && cur.reason === "dismiss" && now - (cur.closedAt || 0) < POPUP_DISMISS_GUARD_MS) {
    setShared("keep.activePopup", { ...cur, reason: "toggle" });
    return false;
  }
  if (cur?.open && cur.triggerId !== triggerId) {
    closeActivePopup("switch");
  }
  const at = popupAnchor(pressState?.bounds, width, align, 0, 0);
  const overlayId = openOverlay({
    mod,
    kind: "popup",
    width,
    ...(at ? { at } : {}),
    props: { ...props, triggerId },
  });
  markPopupOpened(triggerId, overlayId);
  return true;
}

export function detectAgentKind(raw) {
  const s = String(raw || "").toLowerCase();
  if (!s) return null;
  if (s.includes("antigravity") || s === "agy" || s.startsWith("agy ")) return "agy";
  if (s.includes("claude")) return "claude";
  if (s.includes("codex")) return "codex";
  if (
    s === "omo" ||
    s.startsWith("omo ") ||
    s.includes("/omo") ||
    s.includes("\\omo") ||
    s.includes("omo-native") ||
    s.includes("opencode") ||
    s.includes("oh-my-opencode") ||
    s.includes("oh-my-openagent")
  ) {
    return "omo";
  }
  if (s === "omp" || s.startsWith("omp ") || s.includes("/omp") || s.includes("\\omp") || s.includes("oh-my-pi")) {
    return "omp";
  }
  return null;
}

export function agentMeta(kind, cArg = null) {
  const c = cArg || C();
  return AGENT_DEFS[kind] || { id: kind || "shell", name: kind || "Terminal", icon: I("terminal"), tint: true, color: c.muted };
}

/**
 * Render an agent's icon consistently across header, sidebar, settings, dormant, and dialogs.
 * Uses theme-aware `svg()` when `agent.tint` is true, or `image()` for full-color PNG artwork.
 */
export function renderAgentIcon(agent, size = 16, { c = null, colorOverride = null, opacity = 1 } = {}) {
  const a = agent || { icon: I("terminal"), tint: true, color: "#a1a1aa" };
  const pal = c || C();
  let el;
  if (a.tint && a.tile) {
    const inner = Math.max(10, Math.round(size - 2));
    el = div()
      .w(size)
      .h(size)
      .flex_none()
      .rounded(Math.max(3, Math.round(size * 0.25)))
      .bg(a.tile)
      .flex()
      .items_center()
      .justify_center()
      .child(svg(a.icon).w(inner).h(inner).flex_none().text_color(colorOverride || a.color || pal.fg));
  } else if (a.tint) {
    el = svg(a.icon).w(size).h(size).flex_none().text_color(colorOverride || a.color || pal.fg);
  } else {
    el = image(a.icon).w(size).h(size).flex_none();
  }
  return opacity < 1 ? el.opacity(opacity) : el;
}

export const SCRATCH_PROJECT_KEY = "__no_project__";

export function oklchToHex(L, C, hDeg) {
  const rad = (Number(hDeg) * Math.PI) / 180;
  const a = Number(C) * Math.cos(rad);
  const b = Number(C) * Math.sin(rad);
  const l_ = Number(L) + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = Number(L) - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = Number(L) - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  const lr = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const lb = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  const toSrgb = (x) => {
    const cl = Math.max(0, Math.min(1, x));
    return cl <= 0.0031308 ? 12.92 * cl : 1.055 * Math.pow(cl, 1 / 2.4) - 0.055;
  };
  const byteHex = (v) =>
    Math.round(toSrgb(v) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${byteHex(lr)}${byteHex(lg)}${byteHex(lb)}`;
}

const PROJECT_RING1_ENTRIES = Array.from({ length: 16 }, (_, i) => {
  const hue = (20 + i * 22.5) % 360;
  return { hex: oklchToHex(0.5, 0.14, hue), hue, ring: 1 };
});

const PROJECT_RING2_ENTRIES = Array.from({ length: 16 }, (_, i) => {
  const hue = (20 + i * 22.5 + 11.25) % 360;
  return { hex: oklchToHex(0.41, 0.13, hue), hue, ring: 2 };
});

export const PROJECT_RING1_COLORS = PROJECT_RING1_ENTRIES.map((e) => e.hex);
export const PROJECT_RING2_COLORS = PROJECT_RING2_ENTRIES.map((e) => e.hex);
export const PROJECT_PALETTE = [...PROJECT_RING1_COLORS, ...PROJECT_RING2_COLORS];
export const PROJECT_QUICK_SWATCHES = [0, 2, 4, 6, 8, 10, 12, 14].map((idx) => PROJECT_RING1_COLORS[idx]);
const MONOGRAM_COLORS = PROJECT_RING1_COLORS;

function fnv1aHash(str) {
  let h = 2166136261;
  const s = String(str || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

function hexApproxHue(hex) {
  const m = String(hex || "").trim().match(/^#?([0-9a-f]{6})$/i);
  if (!m) return null;
  const n = parseInt(m[1], 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  if (d === 0) return 0;
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h *= 60;
  if (h < 0) h += 360;
  return h;
}

const ALL_PROJECT_PALETTE_ENTRIES = [...PROJECT_RING1_ENTRIES, ...PROJECT_RING2_ENTRIES];
const HEX_TO_HUE = new Map(ALL_PROJECT_PALETTE_ENTRIES.map((e) => [e.hex.toLowerCase(), e.hue]));

export function pickDistinctProjectColor(existingColors = [], seed = "") {
  const usedList = (Array.isArray(existingColors) ? existingColors : []).filter(Boolean).map((x) => String(x).toLowerCase());
  const usedSet = new Set(usedList);
  const usedHues = usedList.map((hx) => HEX_TO_HUE.get(hx) ?? hexApproxHue(hx)).filter((h) => h != null);

  const pickBest = (candidates) => {
    if (candidates.length === 0) return null;
    if (usedHues.length === 0) {
      return candidates[fnv1aHash(seed) % candidates.length].hex;
    }
    let bestScore = -1;
    let best = [];
    for (const cand of candidates) {
      let minDist = 360;
      for (const uh of usedHues) {
        const diff = Math.abs(cand.hue - uh);
        const ang = Math.min(diff, 360 - diff);
        if (ang < minDist) minDist = ang;
      }
      if (minDist > bestScore + 1e-6) {
        bestScore = minDist;
        best = [cand];
      } else if (Math.abs(minDist - bestScore) <= 1e-6) {
        best.push(cand);
      }
    }
    return best[fnv1aHash(seed) % best.length].hex;
  };

  const ring1Unused = PROJECT_RING1_ENTRIES.filter((e) => !usedSet.has(e.hex.toLowerCase()));
  if (ring1Unused.length > 0) return pickBest(ring1Unused);
  const ring2Unused = PROJECT_RING2_ENTRIES.filter((e) => !usedSet.has(e.hex.toLowerCase()));
  if (ring2Unused.length > 0) return pickBest(ring2Unused);

  const counts = new Map();
  for (const hx of usedList) counts.set(hx, (counts.get(hx) || 0) + 1);
  let minCount = Infinity;
  for (const e of ALL_PROJECT_PALETTE_ENTRIES) {
    const c = counts.get(e.hex.toLowerCase()) || 0;
    if (c < minCount) minCount = c;
  }
  const leastUsed = ALL_PROJECT_PALETTE_ENTRIES.filter((e) => (counts.get(e.hex.toLowerCase()) || 0) === minCount);
  return leastUsed[fnv1aHash(seed) % leastUsed.length].hex;
}

export function isHomeFolder(folder, machineHome = null) {
  const norm = normalizeFolderPath(folder || "");
  if (!norm) return false;
  if (norm === "~") return true;
  const localHome = normalizeFolderPath(home() || "");
  if (localHome && norm === localHome) return true;
  const mh = normalizeFolderPath(machineHome || "");
  if (mh && norm === mh) return true;
  return /^\/(Users|home)\/[^/]+$/.test(norm) || /^[a-zA-Z]:\/(?:Users|home)\/[^/]+$/i.test(norm);
}

function matchesConfiguredBasePrefix(normFolder, settingVal) {
  const custom = normalizeFolderPath(settingVal || "");
  if (!custom) return null;
  const homeDir = normalizeFolderPath(home() || "");
  const exp = custom === "~" ? homeDir : custom.startsWith("~/") && homeDir ? `${homeDir === "/" ? "" : homeDir}/${custom.slice(2)}` : custom;
  const cNorm = canonicalComparePath(normFolder);
  const cBase = canonicalComparePath(exp);
  if (cBase && cNorm.startsWith(`${cBase}/`)) {
    return cNorm.slice(cBase.length + 1);
  }
  if (custom.startsWith("~/")) {
    const rel = custom.slice(1);
    const idx = normFolder.indexOf(`${rel}/`);
    if (idx >= 0) return normFolder.slice(idx + rel.length + 1);
  }
  return null;
}

export function isScratchFolder(folder, settings = null, machine = null) {
  const norm = normalizeFolderPath(folder || "");
  if (!norm) return false;
  if (/(^|\/)\.(herdr|keep)\/scratch(\/|$)/.test(norm)) return true;
  const ms = settings && !settings.machineSettings && !("worktreeBaseDir" in settings) ? settings : getMachineSettings(machine, settings);
  return matchesConfiguredBasePrefix(norm, ms?.scratchBaseDir) !== null;
}

export function extractWorktreeRepoName(folder, settings = null, machine = null) {
  const norm = normalizeFolderPath(folder || "");
  if (!norm) return null;
  const wtMatch = norm.match(/\/\.keep-worktrees\/([^/]+)\//);
  if (wtMatch) return wtMatch[1];
  const ms = getMachineSettings(machine, settings);
  const rel = matchesConfiguredBasePrefix(norm, ms?.worktreeBaseDir);
  if (rel) {
    const first = rel.split("/").filter(Boolean)[0];
    if (first) return first;
  }
  return null;
}

export function isManagedWorktreePath(folder, settings = null, machine = null) {
  const norm = normalizeFolderPath(folder || "");
  if (!norm) return false;
  return norm.includes("/.keep-worktrees/") || Boolean(extractWorktreeRepoName(norm, settings, machine));
}

export function projectMonogram(name, colorOverride = null) {
  const clean = String(name || "").trim();
  if (!clean) return { code: "PR", color: colorOverride || MONOGRAM_COLORS[0] };
  const parts = clean.split(/[-_\s/]+/).filter(Boolean);
  let code = "";
  if (parts.length >= 2) {
    code = (parts[0][0] + parts[1][0]).toUpperCase();
  } else {
    code = clean.slice(0, 2).toUpperCase();
  }
  const color = colorOverride || MONOGRAM_COLORS[fnv1aHash(clean) % MONOGRAM_COLORS.length];
  return { code, color };
}

export function renderProjectIcon(projectName, { isScratch = false, size = 16, c = null, opacity = 1, color = null, faviconPath = null } = {}) {
  const pal = c || C();
  let el;
  const showFav = !isScratch && Boolean(faviconPath) && getSettings().showRepoFavicons !== false;
  if (isScratch) {
    el = svg(I("message-square-dashed")).w(size).h(size).flex_none().text_color(pal.dim);
  } else if (showFav) {
    const r = Math.max(3, Math.round(size * 0.25));
    el = div()
      .w(size)
      .h(size)
      .flex_none()
      .rounded(r)
      .bg(pal.raised)
      .overflow_hidden()
      .flex()
      .items_center()
      .justify_center()
      .child(image(faviconPath).w(size).h(size).flex_none());
  } else {
    const { code, color: finalColor } = projectMonogram(projectName, color);
    const fs = Math.max(8, Math.round(size * 0.53));
    el = div()
      .w(size)
      .h(size)
      .flex_none()
      .rounded(Math.max(3, Math.round(size * 0.25)))
      .bg(finalColor)
      .flex()
      .items_center()
      .justify_center()
      .child(div().text_size(fs).font_bold().text_color("#ffffff").child(code));
  }
  return opacity < 1 ? el.opacity(opacity) : el;
}

export function middleTruncate(str, maxLen = 24) {
  const s = String(str || "");
  if (!s || s.length <= maxLen || maxLen < 5) return s;
  const head = Math.floor((maxLen - 1) * 0.48);
  const tail = maxLen - 1 - head;
  return `${s.slice(0, head)}…${s.slice(s.length - tail)}`;
}

export { SUPPORTED_LOCALES as I18N_LOCALES, MESSAGES as I18N_MESSAGES, normalizeLocale };

export function getLocalHostLabel() {
  return shared("keep.localHostLabel") || t("common.thisComputer");
}

export function formatLocalMachineScope() {
  const host = shared("keep.localHostLabel");
  return host ? t("daemon.localHostNamed", { host }) : t("daemon.localHostUnnamed");
}

export async function refreshLocalHostLabel() {
  const cached = shared("keep.localHostLabel");
  if (cached) return cached;
  let label = "";
  const plat = hostWindow()?.platform || "macos";
  if (plat === "macos") {
    const r = await exec("scutil", ["--get", "ComputerName"], { timeout: 2000 }).catch(() => null);
    if (r?.code === 0 && r.stdout?.trim()) label = r.stdout.trim();
  }
  if (!label) {
    const r2 = await exec("hostname", ["-s"], { timeout: 2000 }).catch(() => null);
    if (r2?.code === 0 && r2.stdout?.trim()) label = r2.stdout.trim();
  }
  const finalLabel = label || "";
  if (finalLabel) setShared("keep.localHostLabel", finalLabel);
  return finalLabel || t("common.thisComputer");
}

export function isTwoLineCard(item) {
  if (!item) return true;
  const hasBranch = Boolean(item.branch);
  const hasScratchMachine = !hasBranch && Boolean(item.isScratch && item.machineLabel);
  const hasPr = Boolean(item.pr && !item.pr.none);
  const hasDiff = Boolean(hasPr && ((item.pr.additions || 0) > 0 || (item.pr.deletions || 0) > 0));
  const hasExtraTerms = (item.panes?.filter((p) => p.terminal).length || 0) > 1;
  return !hasBranch && !hasScratchMachine && !hasPr && !hasDiff && !hasExtraTerms;
}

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
  const t = theme() || {};
  const hs = typeof hostSettings === "function" ? hostSettings() : null;
  const isDark = typeof hs?.dark === "boolean" ? hs.dark : isHexDark(t.background || "#09090b");
  const key = [
    isDark ? 1 : 0,
    t.canvas || "",
    t.chrome || "",
    t.surface || "",
    t.background || "",
    t.popover || "",
    t.raised || "",
    t.hover || "",
    t.selected || "",
    t.border || "",
    t.input || "",
    t.foreground || "",
    t.muted || "",
    t.dim || "",
    t.accent || "",
    t.accent_foreground || "",
    t.solid || "",
    t.solid_foreground || "",
    t.working || "",
    t.blocked || "",
    t.done || "",
  ].join("|");
  if (_paletteCacheKey === key && _paletteCacheObj) {
    return _paletteCacheObj;
  }

  let out;
  if (isDark) {
    out = {
      isDark: true,
      canvas: t.canvas || "#08090b",
      chrome: t.chrome || "#0e1016",
      surface: t.surface || "#08090b",
      background: t.background || "#08090b",
      popover: t.popover || "#141821",
      raised: t.raised || "#1a202d",
      hover: t.hover || "#212838",
      selected: t.selected || "#24314a",
      active: "#26334d",
      btnBg: "#1a202d",
      inputBg: "#1a202d",
      codeBg: "#08090b",
      scrim: "#020308a8",
      rimTop: "#ffffff20",
      floatEdge: "#ffffff18",
      shadowBacking: "#00000048",
      rowAlt: "#ffffff06",
      border: t.border || "#1c212c",
      borderSubtle: "#161a24",
      borderStrong: "#2d3548",
      focusBorder: "#3b82f6",
      input: t.input || "#1a202d",
      fg: t.foreground || "#f3f4f6",
      muted: t.muted || "#9ca3af",
      dim: t.dim || "#868e9c",
      accent: t.accent || "#3b82f6",
      accentFg: t.accent_foreground || "#ffffff",
      accentSurface: "#132035",
      accentBorder: "#27477a",
      solid: t.solid || "#f3f4f6",
      solidFg: t.solid_foreground || "#08090b",
      selRail: "#3b82f6",
      working: t.working || "#38bdf8",
      workingSurface: "#0c2231",
      workingBorder: "#1b4d6d",
      blocked: t.blocked || "#f59e0b",
      blockedSurface: "#291e08",
      blockedBorder: "#5e4312",
      done: t.done || "#34d399",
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
      indigo: "#818cf8",
      indigoSurface: "#191c3a",
      indigoSoft: "#111325",
      indigoBorder: "#363d7a",
      sleeping: "#868e9c",
      sleepingSurface: "#151923",
      switchKnob: "#f3f4f6",
      switchKnobOff: "#9ca3af",
    };
  } else {
    out = {
      isDark: false,
      canvas: t.canvas || "#ffffff",
      chrome: t.chrome || "#f2f4f8",
      surface: t.surface || "#ffffff",
      background: t.background || "#ffffff",
      popover: t.popover || "#ffffff",
      raised: t.raised || "#e6eaf1",
      hover: t.hover || "#dde3ed",
      selected: t.selected || "#d5e2f7",
      active: "#ccdcf6",
      btnBg: "#e6eaf1",
      inputBg: "#e6eaf1",
      codeBg: "#f6f8fb",
      scrim: "#0f172a4a",
      rimTop: "#ffffffeb",
      floatEdge: "#0f172a1c",
      shadowBacking: "#0f172a14",
      rowAlt: "#0f172a06",
      border: t.border || "#dde2ec",
      borderSubtle: "#e6e9ef",
      borderStrong: "#c5cddc",
      focusBorder: "#1d4ed8",
      input: t.input || "#e6eaf1",
      fg: t.foreground || "#111827",
      muted: t.muted || "#4b5563",
      dim: t.dim || "#6b7280",
      accent: t.accent || "#1d4ed8",
      accentFg: t.accent_foreground || "#ffffff",
      accentSurface: "#dbeafe",
      accentBorder: "#93c5fd",
      solid: t.solid || "#111827",
      solidFg: t.solid_foreground || "#ffffff",
      selRail: "#1d4ed8",
      working: t.working || "#0369a1",
      workingSurface: "#e0f2fe",
      workingBorder: "#7dd3fc",
      blocked: t.blocked || "#b45309",
      blockedSurface: "#fef3c7",
      blockedBorder: "#fcd34d",
      done: t.done || "#047857",
      doneSurface: "#dcfce7",
      doneBorder: "#86efac",
      diffAdd: "#15803d",
      diffDel: "#b91c1c",
      error: "#dc2626",
      errorFg: "#ffffff",
      errorSurface: "#fee2e2",
      errorBorder: "#fca5a5",
      violet: "#7e22ce",
      violetSurface: "#ede9fe",
      indigo: "#4338ca",
      indigoSurface: "#e0e7ff",
      indigoSoft: "#eef2ff",
      indigoBorder: "#a5b4fc",
      sleeping: "#6b7280",
      sleepingSurface: "#eaecf0",
      switchKnob: "#ffffff",
      switchKnobOff: "#6b7280",
    };
  }

  _paletteCacheKey = key;
  _paletteCacheObj = out;
  return out;
}

// =========================================================================
// Shared Variation C (Monotone Step Bleed, 13px-Calibrated) & Shadow Primitives
// =========================================================================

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
  let content = col ? v_flex().flex_1().min_w(0).px(px).py(py).gap(gap).justify_center() : h_flex().flex_1().min_w(0).px(px).py(py).gap(gap).items_center().justify_between();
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
    row = row.on_mouse_down("right", onRightClick);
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
    accent: { bg: c.accentSurface, fg: c.accent },
    violet: { bg: c.violetSurface, fg: c.violet },
  };
  const t = tones[tone] || tones.neutral;
  let el = h_flex().flex_none().h(22).px(7).rounded(3).bg(t.bg).items_center().gap(4);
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
    let dotEl = div().w(5).h(5).rounded_full().bg(t.fg);
    if (pulseDot) dotEl = dotEl.loop("opacity", { from: 0.4, to: 1, period: 1150 });
    el = el.child(dotEl);
  }
  if (icon) {
    let iconEl = svg(I(icon)).w(12).h(12).flex_none().text_color(t.fg);
    if (spin) iconEl = iconEl.spin(900);
    el = el.child(iconEl);
  }
  return el.child(div().text_size(UI.fsSub).font_medium().text_color(t.fg).child(label));
}

export function zedKbd(c, text) {
  return div().flex_none().text_size(UI.fsMeta).text_color(c.dim).child(text);
}

export function zedColHead(c, leftLabel, rightEl = null, borderTop = false) {
  let el = h_flex()
    .flex_none()
    .w_full()
    .h(UI.colHeadH)
    .px(12)
    .bg(c.chrome)
    .when(borderTop, (x) => x.mt(4))
    .items_center()
    .justify_between()
    .gap(8)
    .child(div().text_size(UI.fsMeta).font_semibold().text_color(c.dim).truncate().child(String(leftLabel || "").toUpperCase()));
  if (rightEl != null) {
    el = el.child(typeof rightEl === "string" || typeof rightEl === "number" ? div().text_size(UI.fsMeta).text_color(c.dim).flex_none().child(String(rightEl)) : rightEl);
  }
  return el;
}

export function zedDlgHead(c, { icon = null, iconColor = null, title, rightEl = null, onClose = null, closeId = "dlg-close" }) {
  return h_flex()
    .flex_none()
    .w_full()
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
        .gap(7)
        .items_center()
        .when(Boolean(icon), (el) => el.child(svg(I(icon)).w(UI.icon).h(UI.icon).text_color(iconColor || c.muted)))
        .child(div().text_size(UI.fsTitle).font_semibold().text_color(c.fg).truncate().child(title || ""))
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
 * Multi-layer unclipped elevation shadow card: NEVER places overflow_hidden on the same div as shadow_*!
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

export function zedPopupFrame(c, { id = "popup-frame", width = null, radius: _radius = 8, onDismiss: _onDismiss = null, focusHandle = null, onKeyDown = null, child }) {
  let el = div().id(id).bg(c.popover);
  el = width != null ? el.w(width) : el.w_full();
  return el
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

export const DEFAULT_SNOOZE_PRESETS = [
  { kind: "after", minutes: 60 },
  { kind: "after", minutes: 180 },
  { kind: "at", day: "today", time: "18:00" },
  { kind: "at", day: "tomorrow", time: "09:00" },
  { kind: "at", day: "monday", time: "09:00" },
];

export const DEFAULT_WORKTREE_CLEANUP = {
  mode: "custom",
  worktreeOnDelete: true,
  worktreeOnMerge: false,
  worktreeAfterDays: null,
  worktreeSettledAfterDays: null,
  worktreeUnchanged: false,
  worktreeKeepWhen: "uncommitted-changes",
};

const LOCAL_ONLY_PREF_KEYS = new Set([
  "sidebarWorkingShelfEnabled",
  "boringSidebarEnabled",
  "boringSidebarMultilineRows",
  "sidebarProjectGroupingMode",
  "sidebarProjectSortOrder",
  "sidebarThreadSortOrder",
  "timestampFormat",
  "uxGroupAttention",
  "uxHighlightNeedsYou",
  "uxSelectionStyle",
  "uxCompactRows",
  "uxQuietChrome",
  "showRepoFavicons",
  "confirmThreadUnpin",
  "confirmThreadArchive",
  "confirmThreadDelete",
  "confirmTerminalClose",
  "collapsedProjectKeys",
  "language",
]);

const SYNCED_SETTINGS_KEYS = new Set([
  "sidebarAutoSettleOnMerge",
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleKeepPullRequests",
  "snoozePresets",
  "worktreeCleanup",
  "projectCleanupOverrides",
  "settledThreadCleanupAction",
  "unloadSettledWhenIdle",
  "unloadGraceSeconds",
  "unloadSnoozedWhenIdle",
  "autoResumeOnUnsettle",
  "omoCloseDaemonOnUnload",
  "projectOrder",
  "prPollSeconds",
  "workingHysteresisMs",
  "projectsBaseDir",
  "worktreeBaseDir",
  "scratchBaseDir",
  "machineSettings",
]);

function pickKeys(src, keys) {
  const out = {};
  if (!src || typeof src !== "object" || !keys) return out;
  const keySet = keys instanceof Set ? keys : new Set(keys);
  for (const k of Object.keys(src)) {
    if (keySet.has(k) && src[k] !== undefined) {
      out[k] = src[k];
    }
  }
  return out;
}

export const MACHINE_SCOPED_KEYS = [
  "projectsBaseDir",
  "worktreeBaseDir",
  "scratchBaseDir",
  "worktreeCleanup",
  "settledThreadCleanupAction",
  "unloadSettledWhenIdle",
  "unloadGraceSeconds",
  "unloadSnoozedWhenIdle",
  "autoResumeOnUnsettle",
  "omoCloseDaemonOnUnload",
  "sidebarAutoSettleOnMerge",
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleKeepPullRequests",
];

export const DEFAULT_SETTINGS = {
  sidebarWorkingShelfEnabled: true,
  boringSidebarEnabled: false,
  boringSidebarMultilineRows: false,
  sidebarProjectGroupingMode: "repository",
  sidebarProjectSortOrder: "updated_at",
  sidebarThreadSortOrder: "updated_at",
  timestampFormat: "relative",
  uxGroupAttention: false,
  uxHighlightNeedsYou: false,
  uxSelectionStyle: "rail",
  uxCompactRows: false,
  uxQuietChrome: false,
  showRepoFavicons: true,
  confirmThreadUnpin: false,
  confirmThreadArchive: false,
  confirmThreadDelete: true,
  confirmTerminalClose: true,
  sidebarAutoSettleOnMerge: true,
  sidebarAutoSettleAfterDays: 7,
  sidebarAutoSettleKeepPullRequests: false,
  snoozePresets: DEFAULT_SNOOZE_PRESETS,
  worktreeCleanup: DEFAULT_WORKTREE_CLEANUP,
  projectCleanupOverrides: {},
  settledThreadCleanupAction: "delete_thread",
  unloadSettledWhenIdle: true,
  unloadGraceSeconds: 10,
  unloadSnoozedWhenIdle: false,
  autoResumeOnUnsettle: true,
  omoCloseDaemonOnUnload: true,
  projectOrder: [],
  collapsedProjectKeys: [],
  prPollSeconds: 60,
  workingHysteresisMs: 2000,
  language: "system",
  projectsBaseDir: "",
  worktreeBaseDir: "",
  scratchBaseDir: "",
  machineSettings: {},
};

export function normalizeMachineKey(machine = null) {
  const m = String(machine || "").trim();
  return !m || m === "local" ? "local" : m;
}

function cloneMachineSettingsMap(rawMap) {
  const out = {};
  if (!rawMap || typeof rawMap !== "object") return out;
  for (const [k, v] of Object.entries(rawMap)) {
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    const entry = { ...v };
    if (v.worktreeCleanup && typeof v.worktreeCleanup === "object") {
      entry.worktreeCleanup = { ...DEFAULT_WORKTREE_CLEANUP, ...v.worktreeCleanup };
    }
    out[k] = entry;
  }
  return out;
}

function mergeSettings(raw) {
  const s = { ...DEFAULT_SETTINGS, ...(raw && typeof raw === "object" ? raw : {}) };
  s.worktreeCleanup = { ...DEFAULT_WORKTREE_CLEANUP, ...(raw?.worktreeCleanup || {}) };
  s.projectCleanupOverrides = { ...(raw?.projectCleanupOverrides || {}) };
  s.machineSettings = cloneMachineSettingsMap(raw?.machineSettings);
  if (!Array.isArray(s.snoozePresets) || s.snoozePresets.length === 0) {
    s.snoozePresets = DEFAULT_SNOOZE_PRESETS.map((p) => ({ ...p }));
  }
  if (!Array.isArray(s.projectOrder)) s.projectOrder = [];
  if (!Array.isArray(s.collapsedProjectKeys)) s.collapsedProjectKeys = [];
  return s;
}

export function getMachineSettings(machine = null, rawSettings = null) {
  const s = rawSettings ? mergeSettings(rawSettings) : getSettings();
  const mk = normalizeMachineKey(machine);
  const ov = s.machineSettings?.[mk];
  if (!ov || typeof ov !== "object") return s;
  const merged = { ...s, ...ov };
  merged.worktreeCleanup = ov.worktreeCleanup ? { ...s.worktreeCleanup, ...ov.worktreeCleanup } : s.worktreeCleanup;
  return merged;
}

export function hasMachineOverride(machine = null, key = null, rawSettings = null) {
  const mk = normalizeMachineKey(machine);
  if (mk === "local") return false;
  const s = rawSettings ? mergeSettings(rawSettings) : getSettings();
  const ov = s.machineSettings?.[mk];
  if (!ov || typeof ov !== "object") return false;
  if (!key) {
    return MACHINE_SCOPED_KEYS.some((k) => ov[k] !== undefined);
  }
  return ov[key] !== undefined;
}

export function getSettings() {
  return mergeSettings(shared("keep.settings"));
}

export function settingsFilePath() {
  return `${appHome()}/keep-settings.json`;
}

export function localPrefsFilePath() {
  return `${appHome()}/keep-local-prefs.json`;
}

export function herdrSettingsPath() {
  return `${appHome()}/settings.json`;
}

export function getHerdrAppearance() {
  const cached = shared("keep.appearance");
  if (cached === "dark" || cached === "light" || cached === "system") return cached;
  const hs = typeof hostSettings === "function" ? hostSettings() : null;
  if (hs && (hs.appearance === "dark" || hs.appearance === "light")) return hs.appearance;
  return "system";
}

export async function readHerdrAppearance() {
  try {
    const raw = await readTextFile(herdrSettingsPath());
    if (raw) {
      const parsed = JSON.parse(raw);
      const mode = parsed?.appearance === "dark" ? "dark" : parsed?.appearance === "light" ? "light" : "system";
      setShared("keep.appearance", mode);
      const rawLang = parsed?.language || parsed?.locale || parsed?.ui_language || null;
      const normLang = normalizeLocale(rawLang) || null;
      if ((shared("keep.herdrLanguage") || null) !== normLang) {
        setShared("keep.herdrLanguage", normLang);
      }
      return mode;
    }
  } catch {}
  return getHerdrAppearance();
}

export function getHerdrHostLanguage() {
  const hs = typeof hostSettings === "function" ? hostSettings() : null;
  const fromHost = normalizeLocale(hs?.language || hs?.locale || hs?.ui_language);
  if (fromHost) return fromHost;
  return normalizeLocale(shared("keep.herdrLanguage"));
}

export async function detectSystemLocale() {
  if (typeof checking === "function" && checking()) return "en";
  const plat = hostWindow()?.platform || "macos";
  let raw = "";
  if (plat === "macos") {
    const r = await exec("defaults", ["read", "-g", "AppleLanguages"], { timeout: 3000 }).catch(() => null);
    if (r?.code === 0 && r.stdout) {
      const m = r.stdout.match(/"([^"]+)"/) || r.stdout.match(/([a-zA-Z]{2,3}(?:[-_][a-zA-Z0-9]+)?)/);
      if (m) raw = m[1];
    }
  } else if (plat === "windows") {
    const r = await exec("powershell", ["-NoProfile", "-Command", "[System.Globalization.CultureInfo]::CurrentUICulture.Name"], { timeout: 3000 }).catch(() => null);
    if (r?.code === 0 && r.stdout) raw = r.stdout.trim();
  }
  if (!raw) {
    const rPosix = await exec("sh", ["-c", 'printf %s "${LC_ALL:-${LC_MESSAGES:-${LANGUAGE:-${LANG:-}}}}"'], { timeout: 3000 }).catch(() => null);
    if (rPosix?.code === 0 && rPosix.stdout) {
      raw = rPosix.stdout.trim().split(":")[0];
    }
  }
  const detected = normalizeLocale(raw) || "en";
  if (shared("keep.systemLocale") !== detected) {
    setShared("keep.systemLocale", detected);
  }
  return detected;
}

export function getLanguageSetting() {
  const lang = getSettings().language;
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

export async function setHerdrAppearance(mode) {
  const normalized = mode === "dark" || mode === "light" ? mode : "system";
  setShared("keep.appearance", normalized);
  const path = herdrSettingsPath();
  try {
    const cur = await readTextFile(path);
    const parsed = cur ? JSON.parse(cur) : {};
    if (normalized === "system") delete parsed.appearance;
    else parsed.appearance = normalized;
    await writeTextFile(path, `${JSON.stringify(parsed, null, 2)}\n`, cur ?? null);
  } catch {}
  return normalized;
}

async function saveLocalPrefsToDisk(next) {
  const path = localPrefsFilePath();
  const localOnly = pickKeys(next, LOCAL_ONLY_PREF_KEYS);
  const payload = `${JSON.stringify(localOnly, null, 2)}\n`;
  try {
    const cur = await readTextFile(path).catch(() => null);
    await writeTextFile(path, payload, cur ?? null);
  } catch {
    try {
      await fs.writeFile(path, payload, "utf8");
    } catch {}
  }
}

export async function loadSettingsFromDisk() {
  if (typeof checking === "function" && checking()) return getSettings();
  await readHerdrAppearance();
  await detectSystemLocale();

  let localPrefs = null;
  try {
    const rawLocal = await readTextFile(localPrefsFilePath());
    if (rawLocal) localPrefs = JSON.parse(rawLocal);
  } catch {}

  let syncedSeed = shared("keep.syncedSettings");
  if (!localPrefs) {
    try {
      const rawLegacy = await readTextFile(settingsFilePath());
      if (rawLegacy) {
        const legacyParsed = JSON.parse(rawLegacy);
        localPrefs = pickKeys(legacyParsed, LOCAL_ONLY_PREF_KEYS);
        await saveLocalPrefsToDisk(localPrefs);
        if (!syncedSeed) {
          syncedSeed = pickKeys(legacyParsed, SYNCED_SETTINGS_KEYS);
          setShared("keep.syncedSettings", syncedSeed);
        }
      }
    } catch {}
  }

  const merged = mergeSettings({
    ...(syncedSeed && typeof syncedSeed === "object" ? syncedSeed : {}),
    ...(localPrefs && typeof localPrefs === "object" ? localPrefs : {}),
  });
  setShared("keep.settings", merged);
  if (!localPrefs) {
    await saveLocalPrefsToDisk(merged);
  }
  return merged;
}

export function updateSettings(patch) {
  const cur = getSettings();
  const next = mergeSettings({
    ...cur,
    ...patch,
    worktreeCleanup: patch.worktreeCleanup ? { ...cur.worktreeCleanup, ...patch.worktreeCleanup } : cur.worktreeCleanup,
    projectCleanupOverrides: patch.projectCleanupOverrides
      ? { ...cur.projectCleanupOverrides, ...patch.projectCleanupOverrides }
      : cur.projectCleanupOverrides,
    machineSettings: patch.machineSettings !== undefined ? patch.machineSettings : cur.machineSettings,
  });
  setShared("keep.settings", next);

  const localPatch = {};
  const syncedPatch = {};
  for (const [k, v] of Object.entries(patch || {})) {
    if (v === undefined) continue;
    if (SYNCED_SETTINGS_KEYS.has(k)) {
      syncedPatch[k] = k === "worktreeCleanup" ? next.worktreeCleanup : k === "projectCleanupOverrides" ? next.projectCleanupOverrides : v;
    } else if (LOCAL_ONLY_PREF_KEYS.has(k)) {
      localPatch[k] = v;
    } else {
      localPatch[k] = v;
    }
  }

  if (Object.keys(localPatch).length > 0) {
    saveLocalPrefsToDisk(next);
  }
  if (Object.keys(syncedPatch).length > 0) {
    const prevSynced = shared("keep.syncedSettings") || {};
    setShared("keep.syncedSettings", { ...prevSynced, ...syncedPatch });
    enqueueDaemonMutation({
      method: "settings.update",
      params: { patch: syncedPatch },
    });
  }
  return next;
}

export function resetSettingKey(key) {
  if (key === "worktreeCleanup") return updateSettings({ worktreeCleanup: { ...DEFAULT_WORKTREE_CLEANUP } });
  if (key === "snoozePresets") return updateSettings({ snoozePresets: DEFAULT_SNOOZE_PRESETS.map((p) => ({ ...p })) });
  return updateSettings({ [key]: DEFAULT_SETTINGS[key] });
}

export function updateMachineSettings(machine = null, patch = {}) {
  const mk = normalizeMachineKey(machine);
  if (mk === "local") {
    const cur = getSettings();
    const ms = { ...cur.machineSettings };
    delete ms.local;
    return updateSettings({ ...patch, machineSettings: ms });
  }
  const cur = getSettings();
  const prevOv = cur.machineSettings?.[mk] || {};
  const nextOv = { ...prevOv, ...patch };
  if (patch.worktreeCleanup) {
    nextOv.worktreeCleanup = { ...(prevOv.worktreeCleanup || cur.worktreeCleanup), ...patch.worktreeCleanup };
  }
  const next = updateSettings({
    machineSettings: {
      ...cur.machineSettings,
      [mk]: nextOv,
    },
  });
  enqueueDaemonMutation({
    method: "settings.update",
    params: { ...toRpcTargetParams(mk), patch },
  });
  return next;
}

export function resetMachineSettings(machine = null, key = null) {
  const mk = normalizeMachineKey(machine);
  if (mk === "local") {
    const patch = {};
    if (key) {
      patch[key] = key === "worktreeCleanup" ? { ...DEFAULT_WORKTREE_CLEANUP } : DEFAULT_SETTINGS[key];
    } else {
      for (const k of MACHINE_SCOPED_KEYS) {
        patch[k] = k === "worktreeCleanup" ? { ...DEFAULT_WORKTREE_CLEANUP } : DEFAULT_SETTINGS[k];
      }
    }
    const next = updateSettings(patch);
    enqueueDaemonMutation({
      method: "settings.reset_machine",
      params: { key },
    });
    return next;
  }
  const cur = getSettings();
  const ms = { ...cur.machineSettings };
  if (ms[mk]) {
    if (!key) {
      delete ms[mk];
    } else {
      const nextOv = { ...ms[mk] };
      delete nextOv[key];
      if (Object.keys(nextOv).length === 0) delete ms[mk];
      else ms[mk] = nextOv;
    }
  }
  const next = updateSettings({ machineSettings: ms });
  enqueueDaemonMutation({
    method: "settings.reset_machine",
    params: { ...toRpcTargetParams(mk), key },
  });
  return next;
}

// =========================================================================
// Schema-Versioned herdr-keepd WebSocket SDK Integration & State Sync
// =========================================================================

let _daemonClient = null;
let _daemonSyncOwner = false;
let _syncUnsubStatus = null;
let _syncUnsubEvent = null;
let _daemonSnapshotPromise = null;
let _lastSyncedLocalCoreId = null;
let _lastHandledReconnectTs = 0;
let _cancelToastTimer = null;
let _cancelOutboxRetryTimer = null;
let _outboxRetryBackoffMs = 1500;
let _syncTimerProvider = null;
const _modTimerEntries = [];
const _daemonHomeCache = new Map();
const _daemonHomePending = new Map();
const _lastSeqByCore = new Map();
const _dormantAckPending = new Map();
const DORMANT_SPLIT_RETRY_MS = 5000;
const _pendingDeletedTabs = new Set();
const _tabCloseRequestedAt = new Map();
const TAB_CLOSE_RETRY_MS = 5000;
const _resumingTabs = new Set();
const OUTBOX_SHARED_KEY = "keep.rpcOutbox";
const RPC_BROKER_OWNER_KEY = "keep.rpcBrokerOwner";
const RPC_BROKER_REQ_KEY = "keep.rpcBrokerReqs";
const RPC_BROKER_RESP_KEY = "keep.rpcBrokerResps";
const RPC_BROKER_POLL_MS = 30;
const RPC_BROKER_PICKUP_GRACE_MS = 1500;
const RPC_BROKER_RESP_TTL_MS = 60000;
const _brokerInFlight = new Set();
let _brokerSeq = 0;
const OUTBOX_MAX_ENTRIES = 200;
const LOCAL_DAEMON_START_COOLDOWN_MS = 10000;
const OUTBOX_RETRY_MIN_MS = 1500;
const OUTBOX_RETRY_MAX_MS = 10000;
const TRANSIENT_OUTBOX_ERR_CODES = new Set([
  "target_offline",
  "peer_offline",
  "disconnected",
  "daemon_offline",
  "connect_failed",
  "timeout",
  "handshake_failed",
]);
const PERMANENT_OUTBOX_ERR_CODES = new Set([
  "invalid_params",
  "unknown_method",
  "not_found",
  "peer_not_installed",
  "peer_version_incompatible",
  "unauthorized",
  "server_too_old",
  "client_too_old",
]);
const SILENT_OUTBOX_METHODS = new Set(["thread.mark_seen", "thread.ack_dormant_pane"]);
let _outboxSeq = 0;
let _outboxFlushRunning = false;
let _localStartAttemptedAt = 0;
let _localStartInFlight = false;
const _syncedMachines = new Set();

function makeTimerProviderFromCx(cx) {
  if (!cx) return null;
  const hasSleep = typeof cx.sleep === "function";
  const hasAfter = typeof cx.timer?.after === "function";
  if (!hasSleep && !hasAfter) return null;
  return {
    sleep: hasSleep ? (ms) => cx.sleep(ms) : null,
    after: hasAfter ? (ms, cb) => cx.timer.after(ms, cb) : null,
  };
}

function syncDefaultTimerProvider() {
  for (let i = _modTimerEntries.length - 1; i >= 0; i--) {
    const entry = _modTimerEntries[i];
    if (!entry?.disposed && typeof entry.provider?.after === "function") {
      setDefaultTimerProvider(entry.provider);
      return entry.provider;
    }
  }
  if (typeof _syncTimerProvider?.after === "function") {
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
  if (typeof _syncTimerProvider?.sleep === "function") {
    setDefaultTimerProvider(_syncTimerProvider);
    return _syncTimerProvider;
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

/**
 * Binds a GPUI mod view context so KeepClient timers work without global setTimeout.
 */
export function bindModTimerContext(cx) {
  if ((typeof checking === "function" && checking()) || !cx) {
    return () => {};
  }
  const entry = {
    disposed: false,
    provider: makeTimerProviderFromCx(cx),
  };
  _modTimerEntries.push(entry);
  syncDefaultTimerProvider();

  if (typeof cx.spawn === "function" && !entry.provider?.sleep) {
    try {
      cx.spawn(async (cAsync) => {
        if (entry.disposed) return;
        const asyncProv = makeTimerProviderFromCx(cAsync);
        if (asyncProv) {
          entry.provider = {
            sleep: asyncProv.sleep
              ? (ms) => {
                  if (entry.disposed) return new Promise(() => {});
                  return asyncProv.sleep(ms);
                }
              : null,
            after: asyncProv.after || entry.provider?.after || null,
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
    releaseTransientRpcClient();
  };
}

function clearOutboxRetryTimer() {
  if (_cancelOutboxRetryTimer) {
    _cancelOutboxRetryTimer();
    _cancelOutboxRetryTimer = null;
  }
}

function scheduleOutboxRetry(cx = null) {
  if (typeof checking === "function" && checking()) return;
  if (!_daemonSyncOwner || !_daemonClient || !_daemonClient.isConnected() || _cancelOutboxRetryTimer) {
    return;
  }
  const delay = _outboxRetryBackoffMs;
  _outboxRetryBackoffMs = Math.min(OUTBOX_RETRY_MAX_MS, Math.round(_outboxRetryBackoffMs * 1.8));
  _cancelOutboxRetryTimer = scheduleSafeTimer(
    delay,
    () => {
      _cancelOutboxRetryTimer = null;
      if (_daemonSyncOwner && _daemonClient && _daemonClient.isConnected() && readRpcOutbox().length > 0) {
        flushDaemonRpcOutbox(cx).catch(() => {});
      }
    },
    syncDefaultTimerProvider()
  );
}

function toRpcTargetParams(target) {
  if (!target) return {};
  if (typeof target === "string") {
    return target === "local" ? {} : { machine: target };
  }
  if (typeof target === "object") {
    const out = {};
    if (target.targetCore) out.target_core = target.targetCore;
    if (target.target_core) out.target_core = target.target_core;
    if (target.machine) out.machine = target.machine;
    return out;
  }
  return {};
}

function readRpcOutbox() {
  const raw = shared(OUTBOX_SHARED_KEY);
  return Array.isArray(raw) ? raw : [];
}

function enqueueDaemonMutation({
  method,
  params = {},
  threadKey = null,
  patch = null,
  projectKey = null,
  projectPatch = null,
  projectRemove = false,
  dedupeKey = null,
}) {
  if (typeof checking === "function" && checking()) return null;
  if (!method) return null;
  const now = Date.now();
  const prev = readRpcOutbox();
  let next = dedupeKey ? prev.filter((item) => item?.dedupeKey !== dedupeKey) : [...prev];
  if (next.length >= OUTBOX_MAX_ENTRIES) {
    next = next.slice(-(OUTBOX_MAX_ENTRIES - 1));
  }
  const entry = {
    id: `${now}-${++_outboxSeq}-${Math.random().toString(36).slice(2, 7)}`,
    createdAt: now,
    method,
    params,
    threadKey,
    patch,
    projectKey,
    projectPatch,
    projectRemove: Boolean(projectRemove),
    dedupeKey,
  };
  next.push(entry);
  setShared(OUTBOX_SHARED_KEY, next);
  if (_daemonSyncOwner && _daemonClient && _daemonClient.isConnected()) {
    flushDaemonRpcOutbox().catch(() => {});
  }
  return entry;
}

function removeOutboxEntryById(entryId) {
  const latest = readRpcOutbox();
  if (latest.length === 0) return;
  const filtered = latest.filter((item) => item?.id !== entryId);
  if (filtered.length !== latest.length) {
    setShared(OUTBOX_SHARED_KEY, filtered);
  }
}

export async function flushDaemonRpcOutbox(cx = null) {
  if (typeof checking === "function" && checking()) return 0;
  if (!_daemonSyncOwner || !_daemonClient || !_daemonClient.isConnected() || _outboxFlushRunning) {
    return 0;
  }
  const snapshot = readRpcOutbox();
  if (snapshot.length === 0) {
    clearOutboxRetryTimer();
    _outboxRetryBackoffMs = OUTBOX_RETRY_MIN_MS;
    return 0;
  }
  _outboxFlushRunning = true;
  let flushed = 0;
  let droppedUserFacingErr = null;
  let hasTransientBlocked = false;
  try {
    const blockedTargets = new Set();
    for (const entry of snapshot) {
      if (!entry?.id || !entry?.method) {
        if (entry?.id) removeOutboxEntryById(entry.id);
        continue;
      }
      if (!_daemonSyncOwner || !_daemonClient || !_daemonClient.isConnected()) break;
      const targetKey = entry.params?.machine || "local";
      if (blockedTargets.has(targetKey)) continue;
      try {
        await _daemonClient.request(entry.method, entry.params || {});
        removeOutboxEntryById(entry.id);
        flushed++;
      } catch (err) {
        const code = typeof err?.code === "string" ? err.code : "";
        const isTransient = TRANSIENT_OUTBOX_ERR_CODES.has(code);
        if (!isTransient || PERMANENT_OUTBOX_ERR_CODES.has(code)) {
          removeOutboxEntryById(entry.id);
          if (!SILENT_OUTBOX_METHODS.has(entry.method) && !droppedUserFacingErr) {
            droppedUserFacingErr = err?.message || code || t("daemon.offline");
          }
        } else {
          hasTransientBlocked = true;
          blockedTargets.add(targetKey);
        }
      }
    }
    if (flushed > 0) cx?.notify?.();
  } finally {
    _outboxFlushRunning = false;
  }
  if (droppedUserFacingErr) {
    showToast(droppedUserFacingErr);
    syncSnapshotFromDaemon(cx).catch(() => {});
  }
  if (flushed > 0) {
    _outboxRetryBackoffMs = OUTBOX_RETRY_MIN_MS;
  }
  // If another popup queued while flushing on a live connection, drain once more.
  if (flushed > 0 && _daemonSyncOwner && _daemonClient && _daemonClient.isConnected() && readRpcOutbox().length > 0) {
    return flushed + (await flushDaemonRpcOutbox(cx));
  }
  if (hasTransientBlocked || readRpcOutbox().length > 0) {
    scheduleOutboxRetry(cx);
  } else {
    clearOutboxRetryTimer();
    _outboxRetryBackoffMs = OUTBOX_RETRY_MIN_MS;
  }
  return flushed;
}

function applyPendingOutboxOverlay(threadsMap, projectsMap) {
  const queue = readRpcOutbox();
  if (queue.length === 0) return;
  for (const entry of queue) {
    if (!entry) continue;
    if (threadsMap && entry.threadKey && entry.patch && typeof entry.patch === "object") {
      const existing = threadsMap[entry.threadKey];
      if (entry.method === "thread.mark_seen") {
        if (existing) {
          const curLast = existing.lastTurn || 0;
          const pSeen = entry.patch.seenTurn || 0;
          threadsMap[entry.threadKey] = {
            ...existing,
            seenTurn: Math.max(existing.seenTurn || 0, pSeen),
            ...(pSeen >= curLast ? { unread: false } : {}),
          };
        }
      } else if (entry.method === "thread.ack_dormant_pane") {
        if (existing) {
          threadsMap[entry.threadKey] = { ...existing, ...entry.patch };
        }
      } else {
        const base = existing || { id: entry.threadKey, createdAt: entry.createdAt || Date.now() };
        threadsMap[entry.threadKey] = {
          ...base,
          ...entry.patch,
          updatedAt: Math.max(base.updatedAt || 0, entry.createdAt || 0),
        };
      }
    }
    if (projectsMap && entry.projectKey) {
      if (entry.projectRemove) {
        delete projectsMap[entry.projectKey];
      } else if (entry.projectPatch && typeof entry.projectPatch === "object") {
        projectsMap[entry.projectKey] = {
          ...(projectsMap[entry.projectKey] || {}),
          ...entry.projectPatch,
        };
      }
    }
  }
}

function resolveDaemonTarget(machine = null) {
  const m = typeof machine === "string" ? machine.trim() : "";
  if (!m || m === "local") return null;
  return { machine: m };
}

function remoteScopedTabKey(machine, rawTabId) {
  if (!machine || !rawTabId || String(rawTabId).includes("/")) return rawTabId;
  return `${machine}/${rawTabId}`;
}

function wireTabIdForMachine(tabId, machine = null) {
  if (!machine) return tabId;
  return normalizeTabId(tabId);
}

function ensureRpcClient() {
  if (typeof checking === "function" && checking()) return null;
  if (_daemonClient && _daemonClient._closed && !_daemonSyncOwner) {
    _daemonClient = null;
  }
  if (!_daemonClient) {
    _daemonClient = new KeepClient({
      clientKind: "herdr-app",
      clientName: "herdr-keep",
      autoReconnect: false,
    });
    _daemonClient.onStatus((st) => {
      if (_daemonSyncOwner || !shared("keep.daemonStatus") || st.status === "incompatible") {
        setShared("keep.daemonStatus", st);
      }
    });
  }
  return _daemonClient;
}

export function releaseTransientRpcClient() {
  if (!_daemonSyncOwner && _daemonClient && _modTimerEntries.length === 0) {
    _daemonClient.disconnect({ keepReconnectFalse: false }).catch(() => {});
  }
}

export function pumpDaemonRpcBroker(cx = null) {
  if (typeof checking === "function" && checking()) return;
  if (!_daemonSyncOwner || !_daemonClient || !_daemonClient.isConnected()) return;
  const queue = shared(RPC_BROKER_REQ_KEY);
  if (!Array.isArray(queue) || queue.length === 0) return;

  const toRun = [];
  for (const item of queue) {
    if (!item?.id || !item?.method) continue;
    if (_brokerInFlight.has(item.id)) continue;
    _brokerInFlight.add(item.id);
    toRun.push(item);
  }
  setShared(RPC_BROKER_REQ_KEY, []);
  if (toRun.length === 0) return;

  const writeResp = (id, payload) => {
    const now = Date.now();
    const prev = shared(RPC_BROKER_RESP_KEY);
    const next = prev && typeof prev === "object" ? { ...prev } : {};
    for (const [k, v] of Object.entries(next)) {
      if (!v || now - (v.ts || 0) > RPC_BROKER_RESP_TTL_MS) {
        delete next[k];
      }
    }
    const entries = Object.entries(next);
    if (entries.length >= 100) {
      entries.sort((a, b) => (a[1]?.ts || 0) - (b[1]?.ts || 0));
      for (let i = 0; i <= entries.length - 100; i++) {
        delete next[entries[i][0]];
      }
    }
    next[id] = { ...payload, ts: now };
    setShared(RPC_BROKER_RESP_KEY, next);
    cx?.notify?.();
  };

  for (const req of toRun) {
    Promise.resolve()
      .then(() => _daemonClient.request(req.method, req.params || {}, { timeoutMs: req.timeoutMs || 15000 }))
      .then(
        (result) => {
          _brokerInFlight.delete(req.id);
          writeResp(req.id, { ok: true, result: result ?? {} });
        },
        (err) => {
          _brokerInFlight.delete(req.id);
          writeResp(req.id, {
            ok: false,
            error: {
              code: typeof err?.code === "string" ? err.code : "rpc_error",
              message: err?.message || String(err || "RPC failed"),
              details: err?.details ?? null,
            },
          });
        }
      );
  }
}

function canUseDaemonRpcBroker() {
  if (_daemonSyncOwner) return false;
  const owner = shared(RPC_BROKER_OWNER_KEY);
  const st = getDaemonStatus();
  return Boolean(owner?.active && st?.status === "connected");
}

function removeBrokerReqById(id) {
  const queue = shared(RPC_BROKER_REQ_KEY);
  if (!Array.isArray(queue) || queue.length === 0) return false;
  const filtered = queue.filter((item) => item?.id !== id);
  if (filtered.length !== queue.length) {
    setShared(RPC_BROKER_REQ_KEY, filtered);
    return true;
  }
  return false;
}

function sendBrokeredRpc(method, params = {}, opts = {}) {
  const timeoutMs = Math.max(100, Number(opts?.timeoutMs) || 15000);
  const pickupGraceMs = Math.max(100, Number(opts?.pickupGraceMs) || RPC_BROKER_PICKUP_GRACE_MS);
  const id = `brk-${Date.now()}-${++_brokerSeq}-${Math.random().toString(36).slice(2, 6)}`;
  const startedAt = Date.now();
  const prevQueue = Array.isArray(shared(RPC_BROKER_REQ_KEY)) ? shared(RPC_BROKER_REQ_KEY) : [];
  setShared(RPC_BROKER_REQ_KEY, [...prevQueue, { id, method, params: params || {}, timeoutMs, createdAt: startedAt }]);

  return new Promise((resolve, reject) => {
    let settled = false;
    let cancelPoll = null;
    const cleanup = () => {
      if (cancelPoll) {
        cancelPoll();
        cancelPoll = null;
      }
    };
    const fallbackDirect = () => {
      const client = ensureRpcClient();
      if (!client || client._closed) {
        reject(new KeepClientError("disconnected", "Daemon client unavailable"));
        return;
      }
      client.request(method, params, opts).then(resolve, reject);
    };
    const poll = () => {
      if (settled) return;
      const resps = shared(RPC_BROKER_RESP_KEY);
      if (resps && typeof resps === "object" && id in resps) {
        settled = true;
        cleanup();
        const entry = resps[id];
        const nextResps = { ...resps };
        delete nextResps[id];
        setShared(RPC_BROKER_RESP_KEY, nextResps);
        if (entry?.ok) {
          resolve(entry.result);
        } else {
          const eObj = entry?.error || {};
          reject(new KeepClientError(eObj.code || "rpc_error", eObj.message || "RPC failed", eObj.details));
        }
        return;
      }

      const elapsed = Date.now() - startedAt;
      const curQueue = shared(RPC_BROKER_REQ_KEY);
      const stillQueued = Array.isArray(curQueue) && curQueue.some((item) => item?.id === id);
      if (stillQueued && (!canUseDaemonRpcBroker() || elapsed >= pickupGraceMs)) {
        settled = true;
        cleanup();
        removeBrokerReqById(id);
        fallbackDirect();
        return;
      }
      if (elapsed >= timeoutMs) {
        settled = true;
        cleanup();
        removeBrokerReqById(id);
        reject(new KeepClientError("timeout", `Request ${method} timed out after ${timeoutMs}ms`));
        return;
      }
      cancelPoll = scheduleSafeTimer(RPC_BROKER_POLL_MS, poll, syncDefaultTimerProvider());
    };
    cancelPoll = scheduleSafeTimer(RPC_BROKER_POLL_MS, poll, syncDefaultTimerProvider());
  });
}

function sendDaemonRpc(fn) {
  if (typeof checking === "function" && checking()) return Promise.resolve(null);
  if (canUseDaemonRpcBroker()) {
    const proxy = Object.create(KeepClient.prototype);
    proxy.request = (method, params = {}, opts = {}) => sendBrokeredRpc(method, params, opts);
    return Promise.resolve().then(() => fn(proxy));
  }
  const client = ensureRpcClient();
  if (!client) return Promise.resolve(null);
  return Promise.resolve().then(() => {
    if (client !== _daemonClient || client._closed) return null;
    return fn(client);
  });
}

export function getDaemonClient() {
  return ensureRpcClient();
}

export function getDaemonStatus() {
  return (
    shared("keep.daemonStatus") || {
      status: "disconnected",
      errorCode: null,
      message: null,
      clientSchema: CLIENT_SCHEMA_VERSION,
      serverSchemaRange: null,
      negotiatedSchema: null,
      serverVersion: null,
      localCoreId: null,
      session: "default",
      managedByApp: false,
    }
  );
}

export function getDaemonPeers() {
  const p = shared("keep.daemonPeers");
  return Array.isArray(p) ? p : [];
}

function mergeSyncedSettingsIntoShared(localSynced, remoteMachineSettings = null) {
  const curSettings = getSettings();
  const localPrefs = pickKeys(curSettings, LOCAL_ONLY_PREF_KEYS);
  const baseSynced = pickKeys(localSynced || {}, SYNCED_SETTINGS_KEYS);
  const nextMachineSettings = {
    ...(curSettings.machineSettings || {}),
    ...(remoteMachineSettings || {}),
  };
  const nextSynced = { ...baseSynced, machineSettings: nextMachineSettings };
  setShared("keep.syncedSettings", nextSynced);
  const merged = mergeSettings({
    ...curSettings,
    ...nextSynced,
    ...localPrefs,
  });
  setShared("keep.settings", merged);
}

function syncPendingDeletedTabsForHost(mAlias, deletedTabsArr, liveKeys) {
  const prefix = mAlias ? `${mAlias}/` : null;
  const incoming = new Set();
  for (const rawId of Array.isArray(deletedTabsArr) ? deletedTabsArr : []) {
    if (!rawId) continue;
    const tabKey = mAlias ? remoteScopedTabKey(mAlias, rawId) : rawId;
    if (!liveKeys?.has(tabKey)) incoming.add(tabKey);
  }
  for (const existing of [..._pendingDeletedTabs]) {
    const belongsToHost = prefix ? existing.startsWith(prefix) : !existing.includes("/");
    if (belongsToHost && !incoming.has(existing)) {
      _pendingDeletedTabs.delete(existing);
    }
  }
  for (const tabKey of incoming) {
    _pendingDeletedTabs.add(tabKey);
  }
}

export function isTabPendingDeletion(tabId) {
  return Boolean(tabId && _pendingDeletedTabs.has(tabId));
}

function closeDeletedTabsInHost(tabKeys) {
  if (typeof checking === "function" && checking()) return;
  if (!_daemonSyncOwner) return;
  const targets = new Set((Array.isArray(tabKeys) ? tabKeys : []).filter(Boolean));
  if (targets.size === 0) return;
  const now = Date.now();
  for (const sp of spaces()) {
    const spTabs = sp?.tabs || [];
    if (spTabs.length === 0) continue;
    const matching = spTabs.filter((tb) => tb?.id && targets.has(tb.id));
    if (matching.length === 0) continue;
    if (matching.length >= spTabs.length) {
      const lastReq = _tabCloseRequestedAt.get(`sp:${sp.id}`) || 0;
      if (now - lastReq < TAB_CLOSE_RETRY_MS) continue;
      _tabCloseRequestedAt.set(`sp:${sp.id}`, now);
      run("space.close", { id: sp.id, confirmed: true });
    } else {
      for (const tb of matching) {
        const lastReq = _tabCloseRequestedAt.get(tb.id) || 0;
        if (now - lastReq < TAB_CLOSE_RETRY_MS) continue;
        _tabCloseRequestedAt.set(tb.id, now);
        run("tab.close", { id: tb.id, confirmed: true });
      }
    }
  }
}

function isNonEmptySnapStr(v) {
  return typeof v === "string" && v.trim().length > 0;
}

function isPlaceholderSnapTitle(title, spaceName = "") {
  if (!isNonEmptySnapStr(title)) return true;
  const trimmed = title.trim();
  if (/^Thread(\s+\d+)?$/i.test(trimmed) || trimmed === "No project") return true;
  if (isNonEmptySnapStr(spaceName) && trimmed === spaceName.trim()) return true;
  return false;
}

function mergeDormantSnapshots(primary, fallback, fallbackTitle = "Thread", spaceName = "") {
  const p = primary && typeof primary === "object" ? primary : {};
  const f = fallback && typeof fallback === "object" ? fallback : {};
  const agent =
    (isNonEmptySnapStr(p.agent) && p.agent !== "shell" ? p.agent : null) ||
    (isNonEmptySnapStr(f.agent) && f.agent !== "shell" ? f.agent : null) ||
    (isNonEmptySnapStr(p.agent) ? p.agent : null) ||
    (isNonEmptySnapStr(f.agent) ? f.agent : null) ||
    "shell";
  const pLines = Array.isArray(p.previewLines) ? p.previewLines : [];
  const fLines = Array.isArray(f.previewLines) ? f.previewLines : [];
  const pTitle = isNonEmptySnapStr(p.title) ? p.title : "";
  const fTitle = isNonEmptySnapStr(f.title) ? f.title : "";
  const pIsDowngradedShell =
    (!isNonEmptySnapStr(p.agent) || p.agent === "shell") && !isNonEmptySnapStr(p.sessionId);
  const fIsRichAgent =
    (isNonEmptySnapStr(f.agent) && f.agent !== "shell") || isNonEmptySnapStr(f.sessionId);
  const effectiveSpace = isNonEmptySnapStr(spaceName)
    ? spaceName
    : pIsDowngradedShell && fIsRichAgent && isNonEmptySnapStr(fallbackTitle)
      ? fallbackTitle
      : "";
  const title =
    (!isPlaceholderSnapTitle(pTitle, effectiveSpace) ? pTitle : "") ||
    (!isPlaceholderSnapTitle(fTitle, effectiveSpace) ? fTitle : "") ||
    pTitle ||
    fTitle ||
    (isNonEmptySnapStr(fallbackTitle) ? fallbackTitle : "Thread");
  return {
    ...f,
    ...p,
    agent,
    machine: p.machine ?? f.machine ?? null,
    sessionId: isNonEmptySnapStr(p.sessionId) ? p.sessionId : (isNonEmptySnapStr(f.sessionId) ? f.sessionId : ""),
    sessionFile: isNonEmptySnapStr(p.sessionFile) ? p.sessionFile : (isNonEmptySnapStr(f.sessionFile) ? f.sessionFile : ""),
    sessionFileExists: Boolean(
      isNonEmptySnapStr(p.sessionFile)
        ? p.sessionFileExists
        : isNonEmptySnapStr(f.sessionFile)
          ? f.sessionFileExists
          : p.sessionFileExists || f.sessionFileExists
    ),
    cwd: isNonEmptySnapStr(p.cwd) ? p.cwd : (isNonEmptySnapStr(f.cwd) ? f.cwd : ""),
    branch: isNonEmptySnapStr(p.branch) ? p.branch : (isNonEmptySnapStr(f.branch) ? f.branch : null),
    isScratch: Boolean(p.isScratch ?? f.isScratch),
    title,
    capturedAt: p.capturedAt || f.capturedAt || Date.now(),
    previewLines: (pLines.length > 0 ? pLines : fLines).slice(-8),
  };
}

function applyServerFullSnapshot(snapRes) {
  if (!snapRes || typeof snapRes !== "object") return;
  if (Array.isArray(snapRes.peers)) {
    setShared("keep.daemonPeers", snapRes.peers);
  }
  if (!snapRes.machines || typeof snapRes.machines !== "object") return;
  const localCoreId = snapRes.local_core_id || _daemonClient?.statusInfo?.localCoreId || null;
  if (localCoreId) _lastSyncedLocalCoreId = localCoreId;
  const machinesMap = snapRes.machines || {};
  const mergedProjects = {};
  const mergedThreads = {};
  const mergedGit = {};
  const mergedPr = {};
  let mergedMachines = null;
  let mergedCleanup = null;
  let syncedLocal = null;
  const remoteMachineSettings = {};

  const coveredRemoteAliases = new Set();

  for (const [cid, mSnap] of Object.entries(machinesMap)) {
    if (!mSnap || typeof mSnap !== "object") continue;
    const isLocal = cid === localCoreId || mSnap.machine == null;
    const mAlias = isLocal ? null : mSnap.machine || null;
    if (mAlias) coveredRemoteAliases.add(mAlias);
    if (Number.isFinite(mSnap.head_seq)) {
      _lastSeqByCore.set(cid, mSnap.head_seq);
    }

    for (const pRec of Object.values(mSnap.projects || {})) {
      if (!pRec?.folder) continue;
      const pm = isLocal ? null : (pRec.machine || mAlias);
      const pKey = projectStorageKey(pm, pRec.folder);
      mergedProjects[pKey] = { ...pRec, key: pKey, machine: pm };
    }

    const hostThreadKeys = new Set();
    for (const [rawId, tRec] of Object.entries(mSnap.threads || {})) {
      if (!tRec) continue;
      const tabKey = isLocal ? rawId : remoteScopedTabKey(mAlias, tRec.id || rawId);
      const snapObj = tRec.snapshot
        ? { ...tRec.snapshot, machine: isLocal ? (tRec.snapshot.machine ?? null) : (tRec.snapshot.machine ?? mAlias) }
        : tRec.snapshot;
      mergedThreads[tabKey] = { ...tRec, id: tabKey, snapshot: snapObj };
      hostThreadKeys.add(tabKey);
    }
    syncPendingDeletedTabsForHost(mAlias, mSnap.deleted_tabs, hostThreadKeys);

    for (const gRec of Object.values(mSnap.git_cache || {})) {
      if (!gRec?.cwd) continue;
      const gm = isLocal ? null : (gRec.machine ?? mAlias);
      mergedGit[locKey(gm, gRec.cwd)] = { ...gRec, machine: gm };
    }

    for (const prRec of Object.values(mSnap.pr_cache || {})) {
      if (!prRec?.root || !prRec?.branch) continue;
      const prm = isLocal ? null : (prRec.machine ?? mAlias);
      mergedPr[prCacheKey(prm, prRec.root, prRec.branch)] = { ...prRec, machine: prm };
    }

    if (isLocal) {
      syncedLocal = mSnap.settings || {};
      if (Array.isArray(mSnap.machines)) mergedMachines = mSnap.machines;
      if (mSnap.cleanup && typeof mSnap.cleanup === "object") mergedCleanup = mSnap.cleanup;
    } else if (mAlias && mSnap.settings && typeof mSnap.settings === "object") {
      const ovSrc =
        mSnap.settings_overrides && typeof mSnap.settings_overrides === "object"
          ? mSnap.settings_overrides
          : mSnap.settings;
      remoteMachineSettings[normalizeMachineKey(mAlias)] = pickKeys(ovSrc, MACHINE_SCOPED_KEYS);
    }
  }

  const pendingRemoteAliases = new Set();
  if (Array.isArray(snapRes.peers)) {
    for (const peer of snapRes.peers) {
      const pName = typeof peer?.name === "string" ? peer.name.trim() : "";
      if (!pName || coveredRemoteAliases.has(pName) || peer?.protocol_mismatch) continue;
      if (
        peer.state === "connecting" ||
        peer.state === "reconnecting" ||
        peer.state === "connected" ||
        peer.state === "starting"
      ) {
        pendingRemoteAliases.add(pName);
      }
    }
  }

  mutateState((d) => {
    if (pendingRemoteAliases.size > 0) {
      for (const [k, v] of Object.entries(d.projects || {})) {
        if (v?.machine && pendingRemoteAliases.has(v.machine) && !mergedProjects[k]) {
          mergedProjects[k] = { ...v };
        }
      }
      for (const [k, v] of Object.entries(d.threads || {})) {
        const slashIdx = k.indexOf("/");
        const aliasFromKey = slashIdx > 0 ? k.slice(0, slashIdx) : null;
        const alias = v?.snapshot?.machine || aliasFromKey;
        if (alias && pendingRemoteAliases.has(alias) && !mergedThreads[k]) {
          mergedThreads[k] = v.snapshot ? { ...v, snapshot: { ...v.snapshot } } : { ...v };
        }
      }
      for (const [k, v] of Object.entries(d.gitCache || {})) {
        if (v?.machine && pendingRemoteAliases.has(v.machine) && !mergedGit[k]) {
          mergedGit[k] = { ...v };
        }
      }
      for (const [k, v] of Object.entries(d.prCache || {})) {
        if (v?.machine && pendingRemoteAliases.has(v.machine) && !mergedPr[k]) {
          mergedPr[k] = { ...v };
        }
      }
    }
    applyPendingOutboxOverlay(mergedThreads, mergedProjects);
    d.projects = mergedProjects;
    d.threads = mergedThreads;
    d.gitCache = mergedGit;
    d.prCache = mergedPr;
    if (mergedMachines) d.machines = mergedMachines;
    if (mergedCleanup) d.cleanup = { ...d.cleanup, ...mergedCleanup };
  });

  const hasLocalEntry = Boolean(
    (localCoreId && machinesMap[localCoreId]) ||
      Object.values(machinesMap).some((m) => m && m.machine == null)
  );
  if (hasLocalEntry) _syncedMachines.add("local");
  for (const alias of coveredRemoteAliases) _syncedMachines.add(alias);

  if (syncedLocal || Object.keys(remoteMachineSettings).length > 0) {
    mergeSyncedSettingsIntoShared(syncedLocal, remoteMachineSettings);
  }
}

function applySingleMachineSnapshot(coreId, mSnap) {
  if (!mSnap || typeof mSnap !== "object") return;
  const localCoreId = _daemonClient?.statusInfo?.localCoreId || null;
  const isLocal = coreId === localCoreId || mSnap.machine == null;
  const mAlias = isLocal ? null : mSnap.machine || null;
  if (Number.isFinite(mSnap.head_seq)) _lastSeqByCore.set(coreId, mSnap.head_seq);
  _syncedMachines.add(isLocal ? "local" : mAlias || "local");

  mutateState((d) => {
    // Remove previous entries belonging to this host before applying fresh host snapshot
    for (const [k, v] of Object.entries(d.projects)) {
      if ((v?.machine ?? null) === mAlias) delete d.projects[k];
    }
    for (const [k, v] of Object.entries(d.gitCache)) {
      if ((v?.machine ?? null) === mAlias) delete d.gitCache[k];
    }
    for (const [k, v] of Object.entries(d.prCache)) {
      if ((v?.machine ?? null) === mAlias) delete d.prCache[k];
    }
    if (isLocal) {
      for (const k of Object.keys(d.threads)) {
        if (!k.includes("/")) delete d.threads[k];
      }
    } else if (mAlias) {
      for (const k of Object.keys(d.threads)) {
        if (k.startsWith(`${mAlias}/`)) delete d.threads[k];
      }
    }

    for (const pRec of Object.values(mSnap.projects || {})) {
      if (!pRec?.folder) continue;
      const pKey = projectStorageKey(mAlias, pRec.folder);
      d.projects[pKey] = { ...pRec, key: pKey, machine: mAlias };
    }
    const hostThreadKeys = new Set();
    for (const [rawId, tRec] of Object.entries(mSnap.threads || {})) {
      if (!tRec) continue;
      const tabKey = isLocal ? rawId : remoteScopedTabKey(mAlias, tRec.id || rawId);
      const snapObj = tRec.snapshot ? { ...tRec.snapshot, machine: isLocal ? (tRec.snapshot.machine ?? null) : mAlias } : tRec.snapshot;
      d.threads[tabKey] = { ...tRec, id: tabKey, snapshot: snapObj };
      hostThreadKeys.add(tabKey);
    }
    syncPendingDeletedTabsForHost(mAlias, mSnap.deleted_tabs, hostThreadKeys);
    for (const gRec of Object.values(mSnap.git_cache || {})) {
      if (!gRec?.cwd) continue;
      d.gitCache[locKey(mAlias, gRec.cwd)] = { ...gRec, machine: mAlias };
    }
    for (const prRec of Object.values(mSnap.pr_cache || {})) {
      if (!prRec?.root || !prRec?.branch) continue;
      d.prCache[prCacheKey(mAlias, prRec.root, prRec.branch)] = { ...prRec, machine: mAlias };
    }
    if (isLocal && Array.isArray(mSnap.machines)) d.machines = mSnap.machines;
    if (isLocal && mSnap.cleanup) d.cleanup = { ...d.cleanup, ...mSnap.cleanup };
    applyPendingOutboxOverlay(d.threads, d.projects);
  });

  if (mSnap.settings) {
    if (isLocal) {
      mergeSyncedSettingsIntoShared(mSnap.settings, null);
    } else if (mAlias) {
      const ovSrc =
        mSnap.settings_overrides && typeof mSnap.settings_overrides === "object"
          ? mSnap.settings_overrides
          : mSnap.settings;
      mergeSyncedSettingsIntoShared(shared("keep.syncedSettings") || {}, {
        [normalizeMachineKey(mAlias)]: pickKeys(ovSrc, MACHINE_SCOPED_KEYS),
      });
    }
  }
}

function applyStatePatchEvent(ev) {
  const data = ev?.data || {};
  const cid = ev?.core_id || data.core_id || null;
  const mAlias = data.machine ?? null;
  const kind = data.kind;
  const entityId = data.entity_id || "";
  const payload = data.payload;
  const seq = Number.isFinite(ev?.seq) ? ev.seq : data.seq;
  if (cid && Number.isFinite(seq)) {
    _lastSeqByCore.set(cid, seq);
  }
  _syncedMachines.add(mAlias || "local");

  if (kind === "update_settings") {
    if (payload && typeof payload === "object") {
      const { __settingsOverrides, ...cleanPayload } = payload;
      if (!mAlias) {
        mergeSyncedSettingsIntoShared(cleanPayload, null);
      } else {
        const ovSrc =
          __settingsOverrides && typeof __settingsOverrides === "object"
            ? __settingsOverrides
            : cleanPayload;
        mergeSyncedSettingsIntoShared(shared("keep.syncedSettings") || {}, {
          [normalizeMachineKey(mAlias)]: pickKeys(ovSrc, MACHINE_SCOPED_KEYS),
        });
      }
    }
    return;
  }

  mutateState((d) => {
    if (kind === "upsert_project" && payload?.folder) {
      const pKey = projectStorageKey(mAlias, payload.folder);
      d.projects[pKey] = { ...payload, key: pKey, machine: mAlias };
    } else if (kind === "remove_project") {
      const remKey = mAlias && entityId.startsWith("local::") ? `${mAlias}::${entityId.slice(7)}` : entityId;
      delete d.projects[remKey];
      delete d.projects[entityId];
    } else if (kind === "upsert_thread" && payload) {
      const tabKey = mAlias ? remoteScopedTabKey(mAlias, payload.id || entityId) : (payload.id || entityId);
      const snapObj = payload.snapshot
        ? { ...payload.snapshot, machine: mAlias ?? payload.snapshot.machine ?? null }
        : payload.snapshot;
      d.threads[tabKey] = { ...payload, id: tabKey, snapshot: snapObj };
      _pendingDeletedTabs.delete(tabKey);
      if (!payload.unloaded || payload.dormantPaneSynced) {
        _dormantAckPending.delete(tabKey);
      }
    } else if (kind === "delete_thread") {
      const tabKey = mAlias ? remoteScopedTabKey(mAlias, entityId) : entityId;
      delete d.threads[tabKey];
      _dormantAckPending.delete(tabKey);
      if (tabKey) _pendingDeletedTabs.add(tabKey);
      if (d.ui.viewingSettledTab === tabKey) d.ui.viewingSettledTab = null;
    } else if (kind === "upsert_git_cache" && payload?.cwd) {
      d.gitCache[locKey(mAlias, payload.cwd)] = { ...payload, machine: mAlias };
    } else if (kind === "upsert_pr_cache" && payload?.root && payload?.branch) {
      d.prCache[prCacheKey(mAlias, payload.root, payload.branch)] = { ...payload, machine: mAlias };
    }
    applyPendingOutboxOverlay(d.threads, d.projects);
  });
  if (kind === "delete_thread" && _daemonSyncOwner) {
    const tabKey = mAlias ? remoteScopedTabKey(mAlias, entityId) : entityId;
    if (tabKey) closeDeletedTabsInHost([tabKey]);
  }
}

async function syncSnapshotFromDaemon(cx = null) {
  if (!_daemonClient || !_daemonClient.isConnected()) return;
  if (_daemonSnapshotPromise) return _daemonSnapshotPromise;
  _daemonSnapshotPromise = (async () => {
    try {
      await flushDaemonRpcOutbox(cx);
      const localCid = _daemonClient.statusInfo?.localCoreId || null;
      const lastSeq = localCid ? _lastSeqByCore.get(localCid) : undefined;
      if (localCid && localCid === _lastSyncedLocalCoreId && Number.isFinite(lastSeq) && lastSeq > 0) {
        try {
          const deltaRes = await _daemonClient.syncSince(null, lastSeq);
          if (deltaRes?.mode === "delta" && Array.isArray(deltaRes.events)) {
            const evCid = deltaRes.core_id || localCid;
            for (const ev of deltaRes.events) {
              applyStatePatchEvent({
                type: "event",
                event: "state.patch",
                core_id: evCid,
                seq: ev.seq,
                data: { ...ev, machine: null },
              });
            }
            if (Number.isFinite(deltaRes.head_seq)) {
              _lastSeqByCore.set(evCid, deltaRes.head_seq);
            }
            _syncedMachines.add("local");
            refreshDaemonPeers().catch(() => {});
            reconcileDormantPanes();
            syncHostChrome();
            cx?.notify?.();
            return;
          }
          if (deltaRes?.mode === "snapshot" && deltaRes.snapshot) {
            applySingleMachineSnapshot(deltaRes.core_id || localCid, deltaRes.snapshot);
            _syncedMachines.add("local");
            refreshDaemonPeers().catch(() => {});
            reconcileDormantPanes();
            syncHostChrome();
            cx?.notify?.();
            return;
          }
        } catch {}
      }
      const snapRes = await _daemonClient.getSnapshot(null);
      applyServerFullSnapshot(snapRes);
      _syncedMachines.add("local");
      reconcileDormantPanes();
      syncHostChrome();
      cx?.notify?.();
    } catch {} finally {
      _daemonSnapshotPromise = null;
    }
  })();
  return _daemonSnapshotPromise;
}

export function markTabSeen(tabId, seenTurn = 0) {
  if (!tabId || (typeof checking === "function" && checking())) return;
  const meta = getState().threads?.[tabId];
  const nextSeen = Math.max(Number(seenTurn) || 0, meta?.lastTurn || 0);
  if (!meta?.unread && (meta?.seenTurn || 0) >= nextSeen) return;
  mutateState((d) => {
    if (d.threads[tabId]) {
      d.threads[tabId].unread = false;
      d.threads[tabId].seenTurn = nextSeen;
    }
  });
  const m = getTabMachine(tabId);
  enqueueDaemonMutation({
    method: "thread.mark_seen",
    params: { ...toRpcTargetParams(resolveDaemonTarget(m)), tab_id: wireTabIdForMachine(tabId, m), seen_turn: nextSeen },
    threadKey: tabId,
    patch: { unread: false, seenTurn: nextSeen },
    dedupeKey: `mark_seen:${tabId}`,
  });
}

export function reconcileDormantPanes() {
  if (typeof checking === "function" && checking()) return;
  const st = getState();
  const allPanes = panes();
  const panesByTab = new Map();
  for (const p of allPanes) {
    if (!p?.tab) continue;
    let arr = panesByTab.get(p.tab);
    if (!arr) {
      arr = [];
      panesByTab.set(p.tab, arr);
    }
    arr.push(p);
  }
  const liveTabs = new Set();
  for (const sp of spaces()) {
    for (const tb of sp.tabs || []) liveTabs.add(tb.id);
  }

  for (const delId of [..._pendingDeletedTabs]) {
    if (!liveTabs.has(delId)) {
      _pendingDeletedTabs.delete(delId);
      _tabCloseRequestedAt.delete(delId);
    }
  }
  if (_pendingDeletedTabs.size > 0) {
    closeDeletedTabsInHost([..._pendingDeletedTabs]);
  }

  const now = Date.now();
  for (const [tabId, meta] of Object.entries(st.threads || {})) {
    if (!meta || !liveTabs.has(tabId) || _pendingDeletedTabs.has(tabId)) continue;
    if (_daemonSyncOwner) {
      const mKey = getTabMachine(tabId) || "local";
      if (!_syncedMachines.has(mKey)) continue;
    }
    const tabPanes = panesByTab.get(tabId) || [];
    const termPanes = tabPanes.filter((p) => p.terminal);
    const dormantPanes = tabPanes.filter((p) => p.mod === "keep-dormant");
    const legacyDormantPanes = tabPanes.filter((p) => p.mod === "t3-dormant");
    const needsSync = (meta.unloaded && !meta.dormantPaneSynced) || (legacyDormantPanes.length > 0 && termPanes.length === 0);

    if (needsSync) {
      const pendingAt = _dormantAckPending.get(tabId) || 0;
      const splitPending = pendingAt > 0 && now - pendingAt < DORMANT_SPLIT_RETRY_MS;
      if (dormantPanes.length === 0 && tabPanes.length > 0 && !splitPending) {
        const spaceObj =
          typeof spaces === "function"
            ? spaces().find((sp) => (meta?.spaceId && sp.id === meta.spaceId) || sp.tabs?.some((tb) => tb.id === tabId))
            : null;
        const legacySnap =
          legacyDormantPanes[0]?.props?.snapshot && typeof legacyDormantPanes[0].props.snapshot === "object"
            ? legacyDormantPanes[0].props.snapshot
            : null;
        const snap = mergeDormantSnapshots(meta.snapshot, legacySnap, meta.title || "Thread", spaceObj?.name || "");
        const lightSnapshot = {
          agent: snap.agent,
          machine: snap.machine ?? getTabMachine(tabId),
          sessionId: snap.sessionId || "",
          sessionFile: snap.sessionFile || "",
          sessionFileExists: Boolean(snap.sessionFileExists),
          cwd: snap.cwd || "",
          branch: snap.branch || null,
          isScratch: Boolean(snap.isScratch),
          title: snap.title || meta.title || "Thread",
          capturedAt: snap.capturedAt || now,
          previewLines: Array.isArray(snap.previewLines) ? snap.previewLines.slice(-8) : [],
        };
        _dormantAckPending.set(tabId, now);
        run("pane.split", {
          direction: "right",
          pane: tabPanes[0].pane,
          mod: "keep-dormant",
          props: { tabId, snapshot: lightSnapshot },
        });
      } else if (dormantPanes.length > 0) {
        for (const p of [...termPanes, ...legacyDormantPanes]) {
          run("pane.close", { pane: p.pane });
        }
        mutateState((d) => {
          if (d.threads[tabId]) {
            d.threads[tabId].unloaded = true;
            if (d.threads[tabId].unloadedAt == null) d.threads[tabId].unloadedAt = now;
            d.threads[tabId].dormantPaneSynced = true;
            d.threads[tabId].pendingClosePanes = [];
          }
        });
        _dormantAckPending.delete(tabId);
        const m = getTabMachine(tabId);
        enqueueDaemonMutation({
          method: "thread.ack_dormant_pane",
          params: { ...toRpcTargetParams(resolveDaemonTarget(m)), tab_id: wireTabIdForMachine(tabId, m) },
          threadKey: tabId,
          patch: { dormantPaneSynced: true },
          dedupeKey: `ack_dormant:${tabId}`,
        });
      }
    } else if (!meta.unloaded && termPanes.length > 0 && (dormantPanes.length > 0 || legacyDormantPanes.length > 0)) {
      for (const dp of [...dormantPanes, ...legacyDormantPanes]) {
        run("pane.close", { pane: dp.pane });
      }
      if (meta.resuming) {
        mutateState((d) => {
          if (d.threads[tabId]) d.threads[tabId].resuming = null;
        });
      }
    }
  }
  syncHostChrome();
}

export function checkPendingDaemonReconnect() {
  if (!_daemonSyncOwner || !_daemonClient) return;
  const reqTs = Number(shared("keep.daemonReconnectReq")?.ts) || 0;
  if (reqTs > _lastHandledReconnectTs) {
    _lastHandledReconnectTs = reqTs;
    _daemonClient.reconnect().catch(() => {});
  }
}

async function maybeAutoStartLocalDaemon() {
  if (typeof checking === "function" && checking()) return;
  if (!_daemonSyncOwner || !_daemonClient) return;
  const now = Date.now();
  if (_localStartInFlight || now - _localStartAttemptedAt < LOCAL_DAEMON_START_COOLDOWN_MS) return;
  _localStartAttemptedAt = now;
  _localStartInFlight = true;
  try {
    const sess = _daemonClient.session || "default";
    const args = ["serve", "--daemon", "--managed-by-app", "--session", sess];
    let res = null;
    if (isMacPlatform()) {
      const stableExe = `${String(home() || "").replace(/[\\/]+$/, "")}/.local/libexec/herdr-keepd/herdr-keepd`;
      res = await exec(stableExe, args, { timeout: 10000 }).catch(() => ({ code: -1 }));
    }
    if (!res || res.code !== 0) {
      res = await exec("herdr-keepd", args, { timeout: 10000 }).catch(() => ({ code: -1 }));
    }
    if (res?.code === 0 && _daemonSyncOwner && _daemonClient && !_daemonClient.isConnected()) {
      _daemonClient.reconnect().catch(() => {});
    }
  } finally {
    _localStartInFlight = false;
  }
}

export function startDaemonSync(cx = null) {
  if (typeof checking === "function" && checking()) return;
  stopDaemonSync({ disconnect: true });
  _daemonSyncOwner = true;
  _syncedMachines.clear();
  _localStartAttemptedAt = 0;
  _localStartInFlight = false;
  _outboxFlushRunning = false;
  _outboxRetryBackoffMs = OUTBOX_RETRY_MIN_MS;
  clearOutboxRetryTimer();
  _syncTimerProvider = makeTimerProviderFromCx(cx);
  syncDefaultTimerProvider();
  _daemonClient = new KeepClient({
    clientKind: "herdr-app",
    clientName: "herdr-keep",
    autoReconnect: true,
  });

  _syncUnsubStatus = _daemonClient.onStatus((st) => {
    setShared("keep.daemonStatus", st);
    if (st.status === "connected") {
      setShared(RPC_BROKER_OWNER_KEY, { active: true, ts: Date.now() });
      pumpDaemonRpcBroker(cx);
      syncSnapshotFromDaemon(cx);
    } else {
      setShared(RPC_BROKER_OWNER_KEY, { active: false, ts: Date.now() });
      syncHostChrome();
      if (st.status === "disconnected" && (st.errorCode === "daemon_offline" || st.errorCode === "connect_failed")) {
        maybeAutoStartLocalDaemon();
      }
    }
    cx?.notify?.();
  });

  _syncUnsubEvent = _daemonClient.onEvent((ev) => {
    if (!ev || ev.type !== "event") return;
    if (ev.event === "state.snapshot") {
      applySingleMachineSnapshot(ev.core_id, ev.data?.snapshot);
      flushDaemonRpcOutbox(cx).catch(() => {});
    } else if (ev.event === "state.patch") {
      applyStatePatchEvent(ev);
    } else if (ev.event === "peer.status" && ev.data) {
      const peers = [...getDaemonPeers()];
      const idx = peers.findIndex((p) => p.core_id === ev.data.core_id || p.name === ev.data.name);
      if (idx >= 0) peers[idx] = ev.data;
      else peers.push(ev.data);
      setShared("keep.daemonPeers", peers);
      if (ev.data.state === "connected") {
        clearOutboxRetryTimer();
        _outboxRetryBackoffMs = OUTBOX_RETRY_MIN_MS;
        flushDaemonRpcOutbox(cx).catch(() => {});
      }
    } else if (ev.event === "cleanup.status" && ev.data?.cleanup) {
      mutateState((d) => {
        d.cleanup = { ...(d.cleanup || {}), ...ev.data.cleanup };
      });
    }
    reconcileDormantPanes();
    cx?.notify?.();
  });

  _daemonClient.connect().catch(() => {});
}

export function stopDaemonSync({ disconnect = true } = {}) {
  _daemonSyncOwner = false;
  clearOutboxRetryTimer();
  _syncTimerProvider = null;
  syncDefaultTimerProvider();
  try { _syncUnsubStatus?.(); } catch {}
  try { _syncUnsubEvent?.(); } catch {}
  _syncUnsubStatus = null;
  _syncUnsubEvent = null;
  _dormantAckPending.clear();
  _pendingDeletedTabs.clear();
  _tabCloseRequestedAt.clear();
  _syncedMachines.clear();
  _brokerInFlight.clear();
  setShared(RPC_BROKER_OWNER_KEY, { active: false, ts: Date.now() });
  setShared(RPC_BROKER_REQ_KEY, []);
  setShared(RPC_BROKER_RESP_KEY, {});
  _localStartAttemptedAt = 0;
  _localStartInFlight = false;
  _outboxFlushRunning = false;
  _outboxRetryBackoffMs = OUTBOX_RETRY_MIN_MS;
  if (disconnect && _daemonClient) {
    _daemonClient.disconnect({ keepReconnectFalse: true }).catch(() => {});
    _daemonClient = null;
    const curSt = getDaemonStatus();
    if (curSt.status === "connected" || curSt.status === "connecting") {
      setShared("keep.daemonStatus", {
        ...curSt,
        status: "disconnected",
        errorCode: null,
        message: null,
      });
    }
  }
}

export async function reconnectDaemon() {
  if (typeof checking === "function" && checking()) return null;
  const reqTs = Date.now();
  setShared("keep.daemonReconnectReq", { ts: reqTs });
  if (_daemonSyncOwner && _daemonClient) {
    _lastHandledReconnectTs = reqTs;
    return _daemonClient.reconnect().catch(() => getDaemonStatus());
  }
  return getDaemonStatus();
}

export async function refreshDaemonPeers() {
  if (typeof checking === "function" && checking()) return [];
  const res = await sendDaemonRpc((c) => c.refreshPeers()).catch(() => null);
  if (Array.isArray(res?.peers)) {
    setShared("keep.daemonPeers", res.peers);
    return res.peers;
  }
  return getDaemonPeers();
}

export function getState() {
  const raw = shared("keep.state");
  if (raw && typeof raw === "object") {
    return {
      threads: raw.threads && typeof raw.threads === "object" ? raw.threads : {},
      projects: raw.projects && typeof raw.projects === "object" ? raw.projects : {},
      ui: {
        searchQuery: "",
        projectFilter: null,
        settledVisibleCount: 10,
        expandedOlderSettled: false,
        collapsedSections: {},
        removedProjectKeys: [],
        viewingSettledTab: null,
        rightPanelTab: "diff",
        toast: null,
        undoStack: [],
        ...(raw.ui || {}),
      },
      cleanup: { lastRun: null, running: false, ...(raw.cleanup || {}) },
      prCache: raw.prCache && typeof raw.prCache === "object" ? raw.prCache : {},
      gitCache: raw.gitCache && typeof raw.gitCache === "object" ? raw.gitCache : {},
      machines: Array.isArray(raw.machines) ? raw.machines : [],
    };
  }
  return {
    threads: {},
    projects: {},
    ui: {
      searchQuery: "",
      projectFilter: null,
      settledVisibleCount: 10,
      expandedOlderSettled: false,
      collapsedSections: {},
      removedProjectKeys: [],
      viewingSettledTab: null,
      rightPanelTab: "diff",
      toast: null,
      undoStack: [],
    },
    cleanup: { lastRun: null, running: false },
    prCache: {},
    gitCache: {},
    machines: [],
  };
}

function cloneThreadsMap(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const k of Object.keys(raw)) {
    const v = raw[k];
    if (v && typeof v === "object") {
      out[k] = v.snapshot ? { ...v, snapshot: { ...v.snapshot } } : { ...v };
    } else {
      out[k] = v;
    }
  }
  return out;
}

function cloneShallowMap(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const k of Object.keys(raw)) {
    const v = raw[k];
    out[k] = v && typeof v === "object" && !Array.isArray(v) ? { ...v } : v;
  }
  return out;
}

export function mutateState(fn) {
  const cur = getState();
  const draft = {
    threads: cloneThreadsMap(cur.threads),
    projects: cloneShallowMap(cur.projects),
    ui: {
      ...cur.ui,
      collapsedSections: { ...(cur.ui?.collapsedSections || {}) },
      removedProjectKeys: Array.isArray(cur.ui?.removedProjectKeys) ? [...cur.ui.removedProjectKeys] : [],
      undoStack: Array.isArray(cur.ui?.undoStack) ? [...cur.ui.undoStack] : [],
      toast: cur.ui?.toast ? { ...cur.ui.toast } : null,
    },
    cleanup: { ...(cur.cleanup || {}) },
    prCache: { ...(cur.prCache || {}) },
    gitCache: { ...(cur.gitCache || {}) },
    machines: Array.isArray(cur.machines) ? [...cur.machines] : [],
  };
  const res = fn(draft);
  const next = res === undefined ? draft : res;
  setShared("keep.state", next);
  return next;
}

export function batchMutateCache({ gitUpdates = null, prUpdates = null } = {}) {
  const gitKeys = gitUpdates ? Object.keys(gitUpdates) : [];
  const prKeys = prUpdates ? Object.keys(prUpdates) : [];
  if (gitKeys.length === 0 && prKeys.length === 0) return null;
  return mutateState((d) => {
    for (const k of gitKeys) d.gitCache[k] = gitUpdates[k];
    for (const k of prKeys) d.prCache[k] = prUpdates[k];
  });
}

export function setUi(patch) {
  return mutateState((st) => {
    st.ui = { ...st.ui, ...patch };
  });
}

export function showToast(message, undoAction = null) {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  if (_cancelToastTimer) {
    _cancelToastTimer();
    _cancelToastTimer = null;
  }
  const now = Date.now();
  mutateState((st) => {
    st.ui.toast = { id, message, undoAction, createdAt: now, expiresAt: now + 5000 };
  });
  if (!(typeof checking === "function" && checking())) {
    _cancelToastTimer = scheduleSafeTimer(5000, () => {
      _cancelToastTimer = null;
      if (getState().ui.toast?.id === id) {
        clearToast();
      }
    });
  }
}

export function clearToast() {
  if (_cancelToastTimer) {
    _cancelToastTimer();
    _cancelToastTimer = null;
  }
  setUi({ toast: null });
}

// =========================================================================
// Time & Snooze preset resolution (matches Herdr Keep exact labels & rules)
// =========================================================================

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

export function computeSnoozePresetTimestamp(preset, nowMs = Date.now()) {
  if (!preset || typeof preset !== "object") return null;
  if (preset.kind === "after") {
    const mins = Math.max(1, Math.min(43200, Number(preset.minutes) || 60));
    return nowMs + mins * 60000;
  }
  if (preset.kind === "at") {
    const [hhStr, mmStr] = String(preset.time || "09:00").split(":");
    const hh = Number(hhStr);
    const mm = Number(mmStr);
    if (!Number.isFinite(hh) || !Number.isFinite(mm)) return null;
    const base = new Date(nowMs);
    const target = new Date(base.getFullYear(), base.getMonth(), base.getDate(), hh, mm, 0, 0);
    if (preset.day === "today") {
      if (target.getTime() <= nowMs + 30000) return null; // already passed today
      return target.getTime();
    }
    if (preset.day === "tomorrow") {
      target.setDate(target.getDate() + 1);
      return target.getTime();
    }
    const wantDay = typeof preset.day === "number" ? preset.day : WEEKDAYS.indexOf(String(preset.day || "monday").toLowerCase());
    const dIdx = wantDay >= 0 ? wantDay : 1;
    let delta = (dIdx - base.getDay() + 7) % 7;
    if (delta === 0 && target.getTime() <= nowMs + 30000) delta = 7;
    target.setDate(target.getDate() + delta);
    return target.getTime();
  }
  return null;
}

export function formatTimeClock(ts, fmt = "relative") {
  const d = new Date(ts);
  const hh = d.getHours();
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (fmt === "24h") return `${String(hh).padStart(2, "0")}:${mm}`;
  const ampm = hh >= 12 ? t("time.pm") : t("time.am");
  const h12 = hh % 12 === 0 ? 12 : hh % 12;
  return t("time.clock12", { ampm, h: h12, mm });
}

export function formatSnoozePresetItem(preset, nowMs = Date.now(), fmt = "relative") {
  const until = computeSnoozePresetTimestamp(preset, nowMs);
  if (!until) return null;
  const target = new Date(until);
  const now = new Date(nowMs);
  const dayStartNow = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dayStartTarget = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime();
  const dayDiff = Math.round((dayStartTarget - dayStartNow) / 86400000);
  const timeStr = formatTimeClock(until, fmt);

  let label = "";
  if (preset.kind === "after") {
    const m = Math.max(1, Number(preset.minutes) || 60);
    if (m < 60) label = m === 1 ? t("snooze.in1Min") : t("snooze.inNMins", { n: m });
    else if (m % 60 === 0 && m < 1440) {
      const h = m / 60;
      label = h === 1 ? t("snooze.in1Hour") : t("snooze.inNHours", { n: h });
    } else if (m % 1440 === 0) {
      const days = m / 1440;
      label = days === 1 ? t("snooze.in1Day") : t("snooze.inNDays", { n: days });
    } else {
      const h = Math.floor(m / 60);
      const rem = m % 60;
      label = t("snooze.inHM", { h, m: rem });
    }
  } else if (dayDiff === 0) {
    const h = target.getHours();
    label = h < 12 ? t("snooze.thisMorning") : h < 17 ? t("snooze.thisAfternoon") : t("snooze.thisEvening");
  } else if (dayDiff === 1) {
    label = t("snooze.tomorrow");
  } else if (target.getDay() === 1 && dayDiff > 1 && dayDiff <= 7) {
    label = t("snooze.nextWeek");
  } else {
    label = t(`snooze.day${target.getDay()}`);
  }

  const sub = dayDiff === 0 ? timeStr : t("snooze.subDayTime", { day: t(`snooze.short${target.getDay()}`), time: timeStr });
  return { preset, until, label, sub, minuteKey: Math.floor(until / 60000) };
}

export function buildSnoozePresetOptions(presets, nowMs = Date.now(), fmt = "relative") {
  const list = Array.isArray(presets) ? presets : DEFAULT_SNOOZE_PRESETS;
  const items = [];
  const seen = new Set();
  for (const p of list.slice(0, 8)) {
    const item = formatSnoozePresetItem(p, nowMs, fmt);
    if (!item) continue;
    if (seen.has(item.minuteKey)) continue;
    seen.add(item.minuteKey);
    items.push(item);
  }
  items.sort((a, b) => a.until - b.until);
  return items;
}

export function formatRelativeAge(ts, fmt = "relative", nowMs = Date.now()) {
  if (!ts) return "";
  if (fmt === "12h" || fmt === "24h" || fmt === "locale") {
    return formatTimeClock(ts, fmt === "locale" ? "12h" : fmt);
  }
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return t("time.now");
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return t("time.min", { n: mins });
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return t("time.hour", { n: hrs });
  const days = Math.floor(hrs / 24);
  if (days < 30) return t("time.day", { n: days });
  return t("time.month", { n: Math.floor(days / 30) });
}

export function formatTimeLeft(ms) {
  if (ms <= 0) return t("time.min", { n: 0 });
  const mins = Math.ceil(ms / 60000);
  if (mins < 60) return t("time.min", { n: mins });
  const hrs = Math.floor(mins / 60);
  const remM = mins % 60;
  if (hrs < 24) return remM > 0 ? t("time.hourMin", { h: hrs, m: remM }) : t("time.hour", { n: hrs });
  const days = Math.floor(hrs / 24);
  const remH = hrs % 24;
  return remH > 0 ? t("time.dayHour", { d: days, h: remH }) : t("time.day", { n: days });
}

export function formatDurationCompact(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return t("time.sec", { n: s });
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return m < 60 ? t("time.minSec", { m, s: rem }) : t("time.hourMin", { h: Math.floor(m / 60), m: m % 60 });
}

// =========================================================================
// Exact Herdr Keep State Machine: Status priority & Shelf classification
// =========================================================================

export function normalizePaneStatus(pane, term, agent = null) {
  if (!pane && !term && !agent) return null;
  const rawTermSt = typeof term?.status === "object" && term.status !== null ? term.status.state : term?.status;
  const st = agent?.status ?? pane?.status ?? rawTermSt ?? null;
  const state = term?.state || "live";
  if (state === "finished" || term?.exit_code > 0 || term?.reason === "failed") {
    if (term?.exit_code && term.exit_code !== 0 && term?.reason !== "killed") return "failed";
  }
  if (st === "blocked") {
    const screenText = String(agent?.title || term?.title || pane?.title || "").toLowerCase();
    if (screenText.includes("question") || screenText.includes("choose") || screenText.includes("select")) {
      return "awaiting_input";
    }
    return "pending_approval";
  }
  if (st === "working") return "working";
  if (st === "done") return "completed";
  if (st === "idle") return "idle";
  return null;
}

const STATUS_RANK = {
  pending_approval: 9,
  awaiting_input: 8,
  working: 7,
  connecting: 6,
  waiting: 5,
  failed: 4,
  plan_ready: 3,
  completed: 2,
  idle: 1,
};

export function pickHighestStatus(panesOfTab, termMap, agentMap = null, tab = null) {
  let best = null;
  let bestRank = 0;
  let bestAgent = null;
  let maxTurn = 0;
  for (const p of panesOfTab) {
    const term = p.terminal ? termMap.get(p.terminal) : null;
    const agent = p.terminal && agentMap ? agentMap.get(p.terminal) : null;
    if (term?.turn && term.turn > maxTurn) maxTurn = term.turn;
    const norm = normalizePaneStatus(p, term, agent);
    const r = norm ? STATUS_RANK[norm] || 0 : 0;
    if (r > bestRank) {
      bestRank = r;
      best = norm;
    }
    const detected =
      detectAgentKind(term?.labels?.["keep.agent"]) ||
      detectAgentKind(agent?.app) ||
      detectAgentKind(agent?.program?.key) ||
      detectAgentKind(p.program) ||
      detectAgentKind(p.app) ||
      detectAgentKind(term?.agent);
    if (!bestAgent && detected) bestAgent = detected;
  }
  if (tab?.status) {
    const tabNorm = tab.status === "blocked" ? "pending_approval" : tab.status === "done" ? "completed" : tab.status;
    const tr = STATUS_RANK[tabNorm] || 0;
    if (tr > bestRank) {
      bestRank = tr;
      best = tabNorm;
    }
  }
  return { status: best, agentKind: bestAgent, maxTurn };
}

// =========================================================================
// Multi-Machine Helpers & Remote Path / Directory Discovery
// =========================================================================

export function locKey(machine, path) {
  return `${machine || "local"}::${path || ""}`;
}

export function prCacheKey(machine, root, branch) {
  return `${machine || "local"}::${root || ""}:${branch || ""}`;
}

export function spaceMachine(spaceOrTabId) {
  if (!spaceOrTabId) return null;
  if (typeof spaceOrTabId === "object") return spaceOrTabId.machine ?? null;
  const sp = spaces().find((x) => x.id === spaceOrTabId || (x.tabs || []).some((t) => t.id === spaceOrTabId));
  return sp?.machine ?? null;
}

export async function refreshMachinesList() {
  await refreshDaemonPeers().catch(() => []);
  try {
    const r = await hc(["machine", "ls", "--json"]);
    if (r?.code === 0 && r.stdout.trim()) {
      const parsed = JSON.parse(r.stdout.trim());
      const list = (parsed.machines || []).filter((m) => !m.temporary);
      mutateState((d) => {
        d.machines = list;
      });
      return list;
    }
  } catch {}
  return getState().machines || [];
}

export function getMachineOptions() {
  const st = getState();
  const hcList = Array.isArray(st.machines) ? st.machines : [];
  const docMachines = typeof machines === "function" ? machines() : [];
  const spMachines = spaces().map((s) => s.machine).filter(Boolean);
  const peersByName = new Map(getDaemonPeers().filter((p) => p?.name).map((p) => [p.name, p]));

  const byName = new Map();
  for (const m of hcList) {
    if (!m?.name) continue;
    byName.set(m.name, {
      name: m.name,
      label: m.name,
      state: m.state || "unknown",
      target: m.target || "",
      version: m.version || null,
      via: Boolean(m.via),
      keeps_running_after_logout: m.keeps_running_after_logout,
      why: m.why || null,
      layout: "loading",
    });
  }
  for (const dm of docMachines) {
    if (!dm?.name) continue;
    const prev = byName.get(dm.name) || { name: dm.name, label: dm.name, state: "connected", target: "" };
    byName.set(dm.name, {
      ...prev,
      layout: dm.layout || prev.layout,
      state: prev.state || (dm.layout === "ready" ? "connected" : dm.layout === "unavailable" ? "unreachable" : "connecting"),
    });
  }
  for (const sm of spMachines) {
    if (!byName.has(sm)) {
      byName.set(sm, { name: sm, label: sm, state: "connected", layout: "ready", target: "" });
    }
  }
  for (const [name, entry] of byName.entries()) {
    const peer = peersByName.get(name);
    if (peer) {
      byName.set(name, {
        ...entry,
        daemonState: peer.state || null,
        daemonVersion: peer.daemon_version || null,
        protocolVersion: peer.protocol_version ?? null,
        protocolMismatch: Boolean(peer.protocol_mismatch),
        daemonErrorCode: peer.error_code || null,
        daemonErrorMessage: peer.message || null,
      });
    }
  }

  return [
    {
      name: null,
      label: t("common.thisComputer"),
      state: "connected",
      layout: "ready",
      target: "local",
    },
    ...Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name)),
  ];
}

export function isWindowsDrivePath(p) {
  return /^[a-zA-Z]:([\\/]|$)/.test(String(p || "").trim());
}

export function isWindowsDriveRoot(p) {
  return /^[a-zA-Z]:[\\/]?$/.test(String(p || "").trim());
}

export function parentDir(p) {
  const clean = normalizeFolderPath(p);
  if (!clean || clean === "/") return "/";
  if (clean === "~") return "~";
  if (/^[a-zA-Z]:\/$/.test(clean)) return clean;
  const idx = clean.lastIndexOf("/");
  if (idx < 0) return "~";
  if (idx === 0) return "/";
  if (/^[a-zA-Z]:$/.test(clean.slice(0, idx))) return `${clean.slice(0, idx)}/`;
  return clean.slice(0, idx);
}

export async function resolveMachineHome(on = null) {
  if (!on) return home();
  if (_daemonHomeCache.has(on)) return _daemonHomeCache.get(on);
  if (_daemonHomePending.has(on)) return _daemonHomePending.get(on);
  const pending = (async () => {
    try {
      const res = await sendDaemonRpc((c) => c.fsStat("~", resolveDaemonTarget(on)));
      const h = String(res?.home || res?.expanded || "").trim();
      if (h) {
        _daemonHomeCache.set(on, h);
        return h;
      }
    } catch {}
    return "~";
  })();
  _daemonHomePending.set(on, pending);
  try {
    return await pending;
  } finally {
    if (_daemonHomePending.get(on) === pending) {
      _daemonHomePending.delete(on);
    }
  }
}

export async function expandMachinePath(rawPath, on = null) {
  const s = String(rawPath || "").trim().replace(/\\/g, "/");
  if (!s) return "";
  if (s === "~" || s.startsWith("~/")) {
    const resolved = await resolveMachineHome(on);
    if (!resolved || resolved === "~") {
      return normalizeFolderPath(s);
    }
    const h = normalizeFolderPath(resolved);
    const expanded = s === "~" ? h : `${h === "/" ? "" : h}/${s.slice(2)}`;
    return normalizeFolderPath(expanded);
  }
  return normalizeFolderPath(s);
}

export function resolveConfiguredBaseDir(settingVal, fallbackRel, machine = null, machineHome = null, allowRemoteAbs = false) {
  const baseHome = normalizeFolderPath(machineHome || (machine ? "~" : home() || "/"));
  const homeJoin = (rel) => `${baseHome === "/" ? "" : baseHome}/${rel}`;
  const raw = normalizeFolderPath(settingVal || "");
  if (raw) {
    if (raw === "~") return baseHome;
    if (raw.startsWith("~/")) return homeJoin(raw.slice(2));
    // Local absolute paths (e.g. macOS external SSD) apply to remote hosts only when explicitly overridden for that host
    if (!machine || allowRemoteAbs) return raw;
  }
  return homeJoin(fallbackRel);
}

export function resolveWorktreeBaseDir(machine = null, machineHome = null, settings = null) {
  const s = settings || getSettings();
  const ms = getMachineSettings(machine, s);
  return resolveConfiguredBaseDir(ms?.worktreeBaseDir, ".keep-worktrees", machine, machineHome, hasMachineOverride(machine, "worktreeBaseDir", s));
}

export function resolveScratchBaseDir(machine = null, machineHome = null, settings = null) {
  const s = settings || getSettings();
  const ms = getMachineSettings(machine, s);
  return resolveConfiguredBaseDir(ms?.scratchBaseDir, ".herdr/scratch", machine, machineHome, hasMachineOverride(machine, "scratchBaseDir", s));
}

const SYSTEM_PARENT_DIRS = new Set(["/", "/Users", "/home", "/etc", "/tmp", "/private/tmp", "/var", "/private/var", "/Volumes"]);

export async function resolveProjectsBaseDir(machine = null, machineHome = null, settings = null) {
  const s = settings || getSettings();
  const ms = getMachineSettings(machine, s);
  const baseHome = normalizeFolderPath(machineHome ?? (await resolveMachineHome(machine)) ?? (machine ? "~" : home() || "/"));
  const rawCfg = normalizeFolderPath(ms?.projectsBaseDir || "");
  if (rawCfg) {
    if (rawCfg === "~") return baseHome;
    if (rawCfg.startsWith("~/")) return `${baseHome === "/" ? "" : baseHome}/${rawCfg.slice(2)}`;
    if (!machine || hasMachineOverride(machine, "projectsBaseDir", s)) return rawCfg;
  }
  const counts = new Map();
  const st = getState();
  for (const p of getAllProjects(st, spaces(), s)) {
    if (p.isScratch || (p.machine ?? null) !== (machine ?? null) || !p.folder) continue;
    if (isHomeFolder(p.folder, baseHome) || isManagedWorktreePath(p.folder, ms, machine)) continue;
    const par = parentDir(p.folder);
    if (!par || par === baseHome || SYSTEM_PARENT_DIRS.has(par)) continue;
    counts.set(par, (counts.get(par) || 0) + 1);
  }
  let best = null;
  let bestCount = 0;
  for (const [dir, cnt] of counts.entries()) {
    if (cnt > bestCount) {
      best = dir;
      bestCount = cnt;
    }
  }
  return best || `${baseHome === "/" ? "" : baseHome}/workspace`;
}

export function parseGitCloneUrl(raw) {
  const s = String(raw || "").trim();
  if (!s || /\s/.test(s)) return null;
  let pathPart = null;
  const protoMatch = /^(?:(?:https?|ssh|git):\/\/[^/]+|file:\/\/)\/(.+)$/i.exec(s);
  if (protoMatch) {
    pathPart = protoMatch[1];
  } else {
    const scpMatch = /^(?:[a-zA-Z0-9._-]+@)?[a-zA-Z0-9.-]+:([^/].*)$/.exec(s);
    if (scpMatch && !/^[a-zA-Z]:/.test(s)) {
      pathPart = scpMatch[1];
    }
  }
  if (!pathPart) return null;
  const cleaned = pathPart.split(/[?#]/)[0].replace(/\/+$/, "");
  const seg = cleaned.split("/").filter(Boolean).pop() || "";
  const repoName = seg.replace(/\.git$/i, "").replace(/[^a-zA-Z0-9._-]/g, "-");
  if (!repoName || repoName === "." || repoName === "..") return null;
  return { url: s, repoName };
}

export async function cloneGitRepository({ url, destFolder, machine = null }) {
  if (typeof checking === "function" && checking()) {
    return { ok: false, error: t("newProject.cloneFailed") };
  }
  const expanded = await expandMachinePath(destFolder, machine);
  if (!expanded) return { ok: false, error: t("newProject.cloneFailed") };
  try {
    const res = await sendDaemonRpc((c) => c.fsClone(url, expanded, resolveDaemonTarget(machine)));
    if (res?.ok) return { ok: true, folder: res.folder || expanded };
    return { ok: false, error: res?.error || t("newProject.cloneFailed") };
  } catch (e) {
    return { ok: false, error: e?.message || t("daemon.offlineOn", { host: formatLocalMachineScope() }) };
  }
}

export async function statMachinePath(rawPath, on = null) {
  const target = String(rawPath || "").trim() || "~";
  if (typeof checking === "function" && checking()) {
    return { path: target, expanded: target, canonical: target, exists: false, isDir: false, home: "" };
  }
  try {
    const res = await sendDaemonRpc((c) => c.fsStat(target, resolveDaemonTarget(on)));
    if (res && typeof res === "object") return res;
  } catch {}
  return { path: target, expanded: target, canonical: target, exists: false, isDir: false, home: "" };
}

export async function discoverMachineRepos(machine = null, { limit = 40, onError = null } = {}) {
  if (typeof checking === "function" && checking()) return [];
  const s = getSettings();
  const st = getState();
  const machineHome = await resolveMachineHome(machine);
  const baseHome = normalizeFolderPath(machineHome || (machine ? "~" : home() || "/"));
  const projects = getAllProjects(st, spaces(), s);
  const ms = getMachineSettings(machine, s);

  const specMap = new Map();
  const addSpec = (rawPath, depth) => {
    const p = normalizeFolderPath(rawPath);
    if (!p) return;
    if (isManagedWorktreePath(p, ms, machine) || isScratchFolder(p, ms, machine)) return;
    const prev = specMap.get(p) || 0;
    if (depth > prev) specMap.set(p, depth);
  };

  const cfgProjectsBase = normalizeFolderPath(ms?.projectsBaseDir || "");
  if (cfgProjectsBase && (!machine || cfgProjectsBase.startsWith("~") || hasMachineOverride(machine, "projectsBaseDir", s))) {
    const expandedCfg = cfgProjectsBase === "~" ? baseHome : cfgProjectsBase.startsWith("~/") ? `${baseHome === "/" ? "" : baseHome}/${cfgProjectsBase.slice(2)}` : cfgProjectsBase;
    addSpec(expandedCfg, 2);
  }

  for (const p of projects) {
    if (p.isScratch || (p.machine ?? null) !== (machine ?? null) || !p.folder) continue;
    if (isHomeFolder(p.folder, baseHome) || isManagedWorktreePath(p.folder, ms, machine)) continue;
    const par = parentDir(p.folder);
    if (par && par !== baseHome && !SYSTEM_PARENT_DIRS.has(par)) {
      addSpec(par, 1);
      const grand = parentDir(par);
      if (grand && grand !== baseHome && !SYSTEM_PARENT_DIRS.has(grand)) {
        addSpec(grand, 2);
      }
    }
  }

  for (const rel of ["workspace", "Projects", "projects", "code", "dev", "src", "repos"]) {
    addSpec(`${baseHome === "/" ? "" : baseHome}/${rel}`, 2);
  }
  addSpec(baseHome, 1);

  const rootSpecs = Array.from(specMap.entries()).map(([p, d]) => `${d}:${p}`);
  let rawRepos = [];
  let rpcErr = null;
  let warnings = [];
  try {
    const res = await sendDaemonRpc((c) => c.fsRepos({ limit, rootSpecs, target: resolveDaemonTarget(machine) }));
    if (Array.isArray(res?.repos)) rawRepos = res.repos;
    if (Array.isArray(res?.warnings)) warnings = res.warnings.filter(Boolean);
  } catch (e) {
    rpcErr = e?.message || t("daemon.offlineOn", { host: formatLocalMachineScope() });
  }

  const excluded = new Set();
  for (const p of projects) {
    if (p.isScratch || (p.machine ?? null) !== (machine ?? null)) continue;
    if (p.folder) excluded.add(canonicalComparePath(p.folder, machine));
    if (p.root) excluded.add(canonicalComparePath(p.root, machine));
    if (p.commonDir?.endsWith("/.git")) excluded.add(canonicalComparePath(p.commonDir.slice(0, -5), machine));
  }

  const dedup = new Map();
  const homePrefix = baseHome === "/" || baseHome === "~" ? "" : `${baseHome}/`;
  for (const r of rawRepos) {
    const canon = canonicalComparePath(r.path, machine);
    if (!canon || excluded.has(canon) || isManagedWorktreePath(canon, ms, machine) || isScratchFolder(canon, ms, machine)) continue;
    if (dedup.has(canon)) continue;
    const displayPath = homePrefix && canon.startsWith(homePrefix) ? `~/${canon.slice(homePrefix.length)}` : (r.displayPath || canon);
    dedup.set(canon, { ...r, path: canon, displayPath });
  }

  const out = Array.from(dedup.values())
    .sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
    .slice(0, limit);
  if (typeof onError === "function") {
    if (rpcErr) onError(rpcErr);
    else if (out.length === 0 && warnings.length > 0) onError(warnings[0]);
  }
  return out;
}

export async function listMachineDirectories(dirPath, on = null, showHidden = false, opts = {}) {
  const target = dirPath && String(dirPath).trim() ? String(dirPath).trim() : "~";
  const offset = Math.max(0, Number(opts?.offset) || 0);
  const limit = Math.max(1, Math.min(1000, Number(opts?.limit) || 100));
  const query = String(opts?.query || "").trim();
  if (typeof checking === "function" && checking()) {
    return { cwd: target, isGit: false, dirs: [], total: 0, hasMore: false, truncated: false, partial: false, error: null };
  }
  try {
    const res = await sendDaemonRpc((c) =>
      c.fsDirs({ path: target, showHidden, offset, limit, query, target: resolveDaemonTarget(on) })
    );
    if (res && typeof res === "object") {
      return {
        cwd: res.cwd || target,
        isGit: Boolean(res.isGit),
        dirs: Array.isArray(res.dirs) ? res.dirs : [],
        total: Number(res.total) || 0,
        hasMore: Boolean(res.hasMore),
        truncated: Boolean(res.truncated || res.hasMore),
        partial: Boolean(res.partial),
        error: res.error || null,
      };
    }
  } catch (e) {
    return {
      cwd: target,
      isGit: false,
      dirs: [],
      total: 0,
      hasMore: false,
      truncated: false,
      partial: false,
      error: e?.message || t("daemon.offlineOn", { host: formatLocalMachineScope() }),
    };
  }
  return {
    cwd: target,
    isGit: false,
    dirs: [],
    total: 0,
    hasMore: false,
    truncated: false,
    partial: false,
    error: t("daemon.offlineOn", { host: formatLocalMachineScope() }),
  };
}

export async function listMachineFiles(dirPath, on = null, opts = {}) {
  const target = dirPath && String(dirPath).trim() ? String(dirPath).trim() : "~";
  const offset = Math.max(0, Number(opts?.offset) || 0);
  const limit = Math.max(1, Math.min(2000, Number(opts?.limit) || 120));
  const query = String(opts?.query || "").trim();
  if (typeof checking === "function" && checking()) {
    return { cwd: target, entries: [], total: 0, hasMore: false, partial: false, error: null };
  }
  try {
    const res = await sendDaemonRpc((c) =>
      c.fsFiles({ path: target, offset, limit, query, target: resolveDaemonTarget(on) })
    );
    if (res && typeof res === "object") {
      return {
        cwd: res.cwd || target,
        entries: Array.isArray(res.entries) ? res.entries : [],
        total: Number(res.total) || 0,
        hasMore: Boolean(res.hasMore),
        partial: Boolean(res.partial),
        error: res.error || null,
      };
    }
  } catch (e) {
    return {
      cwd: target,
      entries: [],
      total: 0,
      hasMore: false,
      partial: false,
      error: e?.message || t("daemon.offlineOn", { host: formatLocalMachineScope() }),
    };
  }
  return {
    cwd: target,
    entries: [],
    total: 0,
    hasMore: false,
    partial: false,
    error: t("daemon.offlineOn", { host: formatLocalMachineScope() }),
  };
}

export async function fetchGitDiff(cwd, on = null) {
  const target = String(cwd || "").trim();
  if (!target || (typeof checking === "function" && checking())) {
    return { cwd: target, repoRoot: null, statusLines: [], diffLines: [] };
  }
  try {
    const res = await sendDaemonRpc((c) => c.fsDiff(target, resolveDaemonTarget(on)));
    if (res && typeof res === "object") {
      return {
        cwd: res.cwd || target,
        repoRoot: res.repoRoot || null,
        statusLines: Array.isArray(res.statusLines) ? res.statusLines : [],
        diffLines: Array.isArray(res.diffLines) ? res.diffLines : [],
      };
    }
  } catch {}
  return { cwd: target, repoRoot: null, statusLines: [], diffLines: [] };
}

export async function readMachineFile(rawPath, on = null, maxBytes = 524288) {
  const target = String(rawPath || "").trim();
  if (!target || (typeof checking === "function" && checking())) {
    return null;
  }
  try {
    const res = await sendDaemonRpc((c) => c.fsRead(target, maxBytes, resolveDaemonTarget(on)));
    if (res && typeof res === "object") return res;
  } catch {}
  return null;
}

export async function probeMachineAgents(on = null) {
  if (typeof checking === "function" && checking()) {
    return { agents: [], home: "" };
  }
  try {
    const res = await sendDaemonRpc((c) => c.probeAgents(resolveDaemonTarget(on)));
    if (res && typeof res === "object") {
      if (on && res.home) _daemonHomeCache.set(on, res.home);
      return {
        agents: Array.isArray(res.agents) ? res.agents : [],
        home: res.home || "",
      };
    }
  } catch {}
  return { agents: [], home: "" };
}

export async function listMachinePrs(locs = []) {
  if (typeof checking === "function" && checking()) return [];
  const byMachine = new Map();
  for (const loc of locs || []) {
    if (!loc?.dir) continue;
    const mk = loc.machine || null;
    if (!byMachine.has(mk)) byMachine.set(mk, []);
    byMachine.get(mk).push(loc.dir);
  }
  const found = [];
  const seenUrls = new Set();
  await Promise.all(
    Array.from(byMachine.entries()).map(async ([machine, folders]) => {
      try {
        const res = await sendDaemonRpc((c) => c.prList(folders, resolveDaemonTarget(machine)));
        for (const pr of res?.prs || []) {
          if (!pr?.url || seenUrls.has(pr.url)) continue;
          seenUrls.add(pr.url);
          found.push({ ...pr, machine });
        }
      } catch {}
    })
  );
  return found;
}

export function normalizeFolderPath(p) {
  const s = String(p || "").trim().replace(/\\/g, "/");
  if (!s) return "";
  if (/^[a-zA-Z]:\/?$/.test(s)) return `${s[0]}:/`;
  return s.length > 1 ? s.replace(/\/+$/, "") : s;
}

export function canonicalComparePath(p, machine = null) {
  let norm = normalizeFolderPath(p);
  if (!norm) return "";
  if (!machine && isMacPlatform()) {
    if (norm === "/private/tmp" || norm.startsWith("/private/tmp/")) {
      norm = "/tmp" + norm.slice("/private/tmp".length);
    } else if (norm === "/private/var" || norm.startsWith("/private/var/")) {
      norm = "/var" + norm.slice("/private/var".length);
    }
  }
  return norm;
}

export function projectStorageKey(machine, folder) {
  return `${machine || "local"}::${normalizeFolderPath(folder)}`;
}

function wireProjectKeyForMachine(pKey, machine = null) {
  if (!machine || !pKey) return pKey;
  const prefix = `${machine}::`;
  return pKey.startsWith(prefix) ? `local::${pKey.slice(prefix.length)}` : pKey;
}

export function registerProject({ name, folder, machine = null, color = undefined, customColor = undefined, customName = undefined, faviconPath = undefined, allowHomeGit = false } = {}) {
  const normFolder = normalizeFolderPath(folder);
  const targetMachine = machine || null;
  if (!normFolder || isScratchFolder(normFolder, null, targetMachine)) return null;
  const stNow = getState();
  const gi = stNow.gitCache?.[locKey(targetMachine, normFolder)] || stNow.gitCache?.[normFolder] || null;
  if (isHomeFolder(normFolder) && !gi?.isGit && !gi?.commonDir && !allowHomeGit) {
    return null;
  }
  const key = projectStorageKey(targetMachine, normFolder);
  const now = Date.now();
  const fallbackName = normFolder === "/" ? "/" : normFolder.split("/").filter(Boolean).pop() || "Project";
  const finalName = String(name || "").trim() || fallbackName;
  let saved = null;
  mutateState((draft) => {
    const prev = draft.projects[key];
    const existingColors = Object.entries(draft.projects)
      .filter(([k]) => k !== key)
      .map(([, v]) => v?.color)
      .filter(Boolean);
    const resolvedColor =
      color !== undefined
        ? color || pickDistinctProjectColor(existingColors, normFolder)
        : prev?.color || pickDistinctProjectColor(existingColors, normFolder);
    saved = {
      ...(prev || {}),
      key,
      name: customName === true ? finalName : prev?.customName ? prev.name : finalName,
      customName: customName !== undefined ? Boolean(customName) : Boolean(prev?.customName),
      folder: normFolder,
      machine: targetMachine,
      color: resolvedColor,
      customColor: customColor !== undefined ? Boolean(customColor) : Boolean(prev?.customColor),
      faviconPath: faviconPath !== undefined ? faviconPath : prev?.faviconPath || "",
      faviconCheckedAt: prev?.faviconCheckedAt || 0,
      createdAt: prev?.createdAt || now,
      updatedAt: now,
    };
    draft.projects[key] = saved;
    if (Array.isArray(draft.ui.removedProjectKeys)) {
      draft.ui.removedProjectKeys = draft.ui.removedProjectKeys.filter((k) => k !== key);
    }
  });
  enqueueDaemonMutation({
    method: "project.upsert",
    params: {
      ...toRpcTargetParams(resolveDaemonTarget(targetMachine)),
      folder: normFolder,
      name: saved?.name || finalName,
      custom_name: saved?.customName,
      color: saved?.color,
      custom_color: saved?.customColor,
      allow_home_git: Boolean(allowHomeGit),
    },
    projectKey: key,
    projectPatch: saved,
  });
  return saved;
}

function resolvePersistedProjectTarget(projectKey) {
  if (!projectKey) return null;
  const st = getState();
  const allSpaces = spaces();
  const s = getSettings();
  const proj = getAllProjects(st, allSpaces, s).find(
    (p) => p.key === projectKey || p.persistedKey === projectKey
  );
  if (!proj || proj.isScratch || !proj.folder) return null;
  const pKey = proj.persistedKey || projectStorageKey(proj.machine ?? null, canonicalComparePath(proj.folder, proj.machine ?? null));
  return { proj, pKey };
}

export function setProjectColor(projectKey, colorHexOrNull = null) {
  const hit = resolvePersistedProjectTarget(projectKey);
  if (!hit) return null;
  const { proj, pKey } = hit;
  let updatedProj = null;
  mutateState((draft) => {
    const existing = draft.projects[pKey];
    const otherColors = Object.entries(draft.projects)
      .filter(([k]) => k !== pKey)
      .map(([, v]) => v?.color)
      .filter(Boolean);
    const nextColor = colorHexOrNull
      ? String(colorHexOrNull).trim()
      : pickDistinctProjectColor(otherColors, proj.folder || proj.name);
    updatedProj = {
      key: pKey,
      name: existing?.name || proj.name || "Project",
      customName: Boolean(existing?.customName),
      folder: existing?.folder || canonicalComparePath(proj.folder, proj.machine ?? null),
      machine: proj.machine ?? null,
      faviconPath: existing?.faviconPath || proj.faviconPath || "",
      faviconCheckedAt: existing?.faviconCheckedAt || 0,
      createdAt: existing?.createdAt || proj.createdAt || Date.now(),
      updatedAt: Date.now(),
      ...(existing || {}),
      color: nextColor,
      customColor: Boolean(colorHexOrNull),
    };
    draft.projects[pKey] = updatedProj;
  });
  const m = proj.machine ?? null;
  const wireColor = colorHexOrNull ? String(colorHexOrNull).trim() : null;
  enqueueDaemonMutation({
    method: "project.set_color",
    params: { ...toRpcTargetParams(resolveDaemonTarget(m)), key: wireProjectKeyForMachine(pKey, m), color: wireColor },
    projectKey: pKey,
    projectPatch: updatedProj,
  });
  return getState().projects[pKey] || null;
}

export function renameProject(projectKey, newName) {
  const cleanName = String(newName || "").trim();
  if (!cleanName) return null;
  const hit = resolvePersistedProjectTarget(projectKey);
  if (!hit) return null;
  const { proj, pKey } = hit;
  let updatedProj = null;
  mutateState((draft) => {
    const existing = draft.projects[pKey];
    const otherColors = Object.entries(draft.projects)
      .filter(([k]) => k !== pKey)
      .map(([, v]) => v?.color)
      .filter(Boolean);
    updatedProj = {
      key: pKey,
      folder: existing?.folder || canonicalComparePath(proj.folder, proj.machine ?? null),
      machine: proj.machine ?? null,
      color: existing?.color || proj.color || pickDistinctProjectColor(otherColors, proj.folder || cleanName),
      customColor: Boolean(existing?.customColor),
      faviconPath: existing?.faviconPath || proj.faviconPath || "",
      faviconCheckedAt: existing?.faviconCheckedAt || 0,
      createdAt: existing?.createdAt || proj.createdAt || Date.now(),
      ...(existing || {}),
      name: cleanName,
      customName: true,
      updatedAt: Date.now(),
    };
    draft.projects[pKey] = updatedProj;
  });
  for (const spId of proj.spaceIds || []) {
    run("space.rename", { id: spId, name: cleanName });
  }
  const m = proj.machine ?? null;
  enqueueDaemonMutation({
    method: "project.rename",
    params: { ...toRpcTargetParams(resolveDaemonTarget(m)), key: wireProjectKeyForMachine(pKey, m), name: cleanName },
    projectKey: pKey,
    projectPatch: updatedProj,
  });
  return getState().projects[pKey] || null;
}

export function openLocalFolder(folder, machine = null) {
  const norm = normalizeFolderPath(folder || "");
  if (!norm || machine) return false;
  const plat = hostWindow()?.platform || "macos";
  if (plat === "macos") exec("open", [norm]).catch(() => {});
  else if (plat === "windows") exec("explorer", [norm]).catch(() => {});
  else exec("xdg-open", [norm]).catch(() => {});
  return true;
}

const FAVICON_CANDIDATES = [
  "favicon.svg",
  "public/favicon.svg",
  "assets/favicon.svg",
  "docs/favicon.svg",
  "app/favicon.svg",
  "src/assets/favicon.svg",
  "static/favicon.svg",
  "web/favicon.svg",
  "docs/public/logo.svg",
  "assets/logo.svg",
  "logo.svg",
  "favicon.png",
  "public/favicon.png",
  "assets/favicon.png",
  "app/icon.png",
  "app/icon.svg",
  "src/app/icon.png",
  "src/app/icon.svg",
  "icon.png",
  "public/apple-touch-icon.png",
  "apple-touch-icon.png",
];

export async function detectProjectFavicon(folder, machine = null) {
  const norm = normalizeFolderPath(folder || "");
  if (!norm || machine || isScratchFolder(norm, null, machine) || isHomeFolder(norm)) return "";
  for (const relCand of FAVICON_CANDIDATES) {
    const srcPath = `${norm === "/" ? "" : norm}/${relCand}`;
    try {
      if (!(await fs.exists(srcPath))) continue;
      const ext = relCand.toLowerCase().endsWith(".svg") ? "svg" : "png";
      const fileName = `${fnv1aHash(norm).toString(16)}.${ext}`;
      const baseApp = String(appHome() || "").replace(/[\\/]+$/, "");
      if (!baseApp) return "";
      const dir = `${baseApp}/keep-favicons`;
      const relOut = `keep-favicons/${fileName}`;
      const dst = `${dir}/${fileName}`;
      const data = await fs.readFile(srcPath);
      if (!data || data.length === 0 || data.length > 512 * 1024) continue;
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(dst, data);
      return relOut;
    } catch {}
  }
  return "";
}

export function removeProject(projectKey, { closeSpaces = false } = {}) {
  if (!projectKey) return;
  const st = getState();
  const s = getSettings();
  const allSpaces = spaces();
  const groupingMode = s.sidebarProjectGroupingMode || "repository";
  const proj = getAllProjects(st, allSpaces, s).find((p) => p.key === projectKey || p.persistedKey === projectKey);
  const targetSpaces = proj ? proj.spaceIds || [] : [];
  const pKey = proj?.persistedKey || (proj?.folder ? projectStorageKey(proj.machine, proj.folder) : projectKey);

  mutateState((draft) => {
    delete draft.projects[projectKey];
    if (pKey) delete draft.projects[pKey];
    if (proj?.folder) {
      const mNorm = normalizeFolderPath(proj.folder);
      for (const [k, v] of Object.entries(draft.projects)) {
        if ((v.machine ?? null) === (proj.machine ?? null) && normalizeFolderPath(v.folder) === mNorm) {
          delete draft.projects[k];
        }
      }
    }
    if (!closeSpaces && targetSpaces.length > 0 && pKey) {
      const removed = new Set(draft.ui.removedProjectKeys || []);
      removed.add(pKey);
      draft.ui.removedProjectKeys = Array.from(removed);
    }
    if (draft.ui.projectFilter === projectKey || draft.ui.projectFilter === pKey) {
      draft.ui.projectFilter = null;
    }
  });

  if (pKey) {
    const m = proj?.machine ?? null;
    enqueueDaemonMutation({
      method: "project.remove",
      params: { ...toRpcTargetParams(resolveDaemonTarget(m)), key: wireProjectKeyForMachine(pKey, m) },
      projectKey: pKey,
      projectRemove: true,
    });
  }

  if (closeSpaces && targetSpaces.length > 0) {
    for (const spId of targetSpaces) {
      run("space.close", { id: spId, confirmed: true });
    }
  }
}

export function resolveEffectiveProject(space, gitInfo, groupingMode) {
  const machine = space?.machine ?? null;
  const mPrefix = machine || "local";
  const folder = space?.folder || "";
  const normFolder = normalizeFolderPath(folder);
  const isHomeNonGit = isHomeFolder(normFolder) && !gitInfo?.isGit && !gitInfo?.commonDir;
  if (isScratchFolder(folder, null, machine) || space?.name === "No project" || isHomeNonGit) {
    return {
      key: SCRATCH_PROJECT_KEY,
      machine,
      name: "No project",
      folder: isHomeNonGit ? "" : folder,
      root: isHomeNonGit ? "" : folder,
      commonDir: null,
      isScratch: true,
    };
  }
  const mainRepoDir = gitInfo?.commonDir?.endsWith("/.git") ? gitInfo.commonDir.slice(0, -5) : null;
  const wtRepoName = extractWorktreeRepoName(folder, null, machine);
  const folderLeaf = folder ? folder.split("/").filter(Boolean).pop() : "";
  const root = gitInfo?.root || folder;
  let name = space?.name || folderLeaf || "Project";
  if (groupingMode === "repository" && gitInfo?.isWorktree && mainRepoDir) {
    name = mainRepoDir.split("/").filter(Boolean).pop() || name;
  } else if (wtRepoName && (!space?.name || space.name === folderLeaf)) {
    name = wtRepoName;
  }
  if (groupingMode === "separate") {
    return { key: `space:${space?.id}`, machine, name, folder, root, commonDir: gitInfo?.commonDir || null, isScratch: false };
  }
  if (groupingMode === "repository" && gitInfo?.commonDir) {
    const repoFolder = canonicalComparePath((gitInfo?.isWorktree && mainRepoDir) || root || folder, machine);
    return { key: `repo:${mPrefix}:${canonicalComparePath(gitInfo.commonDir, machine)}`, machine, name, folder: repoFolder, root: canonicalComparePath(root, machine), commonDir: gitInfo.commonDir, isScratch: false };
  }
  return { key: `path:${mPrefix}:${canonicalComparePath(root || space?.id, machine)}`, machine, name, folder: canonicalComparePath(root || folder, machine), root: canonicalComparePath(root, machine), commonDir: gitInfo?.commonDir || null, isScratch: false };
}

export function getAllProjects(st = null, allSpaces = null, settings = null) {
  const curSt = st || getState();
  const spaceList = allSpaces || spaces();
  const s = settings || getSettings();
  const groupingMode = s.sidebarProjectGroupingMode || "repository";
  const map = new Map();

  for (const sp of spaceList) {
    const gi = curSt.gitCache?.[locKey(sp.machine, sp.folder)] || curSt.gitCache?.[sp.folder] || null;
    const proj = resolveEffectiveProject(sp, gi, groupingMode);
    if (!map.has(proj.key)) {
      map.set(proj.key, {
        ...proj,
        persisted: false,
        persistedKey: null,
        color: null,
        customColor: false,
        faviconPath: "",
        spaceIds: [sp.id],
        updatedAt: 0,
        createdAt: Infinity,
      });
    } else {
      map.get(proj.key).spaceIds.push(sp.id);
    }
  }

  for (const p of Object.values(curSt.projects || {})) {
    if (!p?.folder) continue;
    const pm = p.machine ?? null;
    const pf = normalizeFolderPath(p.folder);
    const gi = curSt.gitCache?.[locKey(pm, pf)] || curSt.gitCache?.[pf] || null;
    if (isScratchFolder(pf, s, pm) || (isHomeFolder(pf) && !gi?.isGit && !gi?.commonDir)) continue;
    let matched = null;
    if (groupingMode !== "separate") {
      const pfCanon = canonicalComparePath(pf, pm);
      for (const entry of map.values()) {
        if ((entry.machine ?? null) !== pm || entry.isScratch) continue;
        if (
          entry.key === p.key ||
          canonicalComparePath(entry.folder, pm) === pfCanon ||
          canonicalComparePath(entry.root, pm) === pfCanon
        ) {
          matched = entry;
          break;
        }
        if (
          groupingMode === "repository" &&
          gi?.commonDir &&
          entry.commonDir &&
          canonicalComparePath(entry.commonDir, pm) === canonicalComparePath(gi.commonDir, pm)
        ) {
          matched = entry;
          break;
        }
      }
    }
    if (matched) {
      matched.persisted = true;
      matched.persistedKey = p.key;
      if (p.customName && p.name) matched.name = p.name;
      if (p.color) matched.color = p.color;
      matched.customColor = Boolean(p.customColor);
      if (p.faviconPath) matched.faviconPath = p.faviconPath;
      if (p.updatedAt) matched.updatedAt = Math.max(matched.updatedAt || 0, p.updatedAt);
      if (p.createdAt) matched.createdAt = Math.min(matched.createdAt || Infinity, p.createdAt);
    } else {
      const pKey = p.key || projectStorageKey(pm, pf);
      if (!map.has(pKey)) {
        map.set(pKey, {
          key: pKey,
          persistedKey: pKey,
          persisted: true,
          machine: pm,
          name: p.name || pf.split("/").filter(Boolean).pop() || "Project",
          folder: pf,
          root: gi?.root || pf,
          commonDir: gi?.commonDir || null,
          color: p.color || null,
          customColor: Boolean(p.customColor),
          faviconPath: p.faviconPath || "",
          spaceIds: [],
          updatedAt: p.updatedAt || p.createdAt || 0,
          createdAt: p.createdAt || p.updatedAt || 0,
        });
      }
    }
  }

  for (const entry of map.values()) {
    if (entry.createdAt === Infinity) entry.createdAt = entry.updatedAt || 0;
  }

  return Array.from(map.values());
}

export function normalizeTabId(tabId) {
  const s = String(tabId || "").trim();
  if (!s) return "";
  const idx = s.indexOf("/");
  return idx > 0 ? s.slice(idx + 1) : s;
}

export function lookupThreadMeta(threadsMap, tabId) {
  if (!threadsMap || !tabId) return null;
  if (threadsMap[tabId]) return threadsMap[tabId];
  const norm = normalizeTabId(tabId);
  if (norm && threadsMap[norm]) return threadsMap[norm];
  for (const [k, v] of Object.entries(threadsMap)) {
    if (normalizeTabId(k) === norm) return v;
  }
  return null;
}

const GENERIC_SHELL_OR_AGENT_TITLE_RE = /^(?:Thread\s+\d+|New thread|keep-dormant|Terminal|zsh|bash|sh|fish|tmux|login|Claude Code|OpenAI Codex|Codex|Antigravity|oh-my-pi|OmO)$/i;
const USER_HOST_TITLE_RE = /^[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+(?::.*)?$/;
const HARNESS_PREFIX_RE = /^(?:π|claude|codex|omp|omo|agy|opencode)\s*[>:|·-]\s*/i;
const SPINNER_PREFIX_RE = /^[\s\u2800-\u28ff✓✔✕✖✗✘⚙\uFE0F●○◉◎◈◆◇⏳🔄◐◓◑◒•·▸▹*~]+/;
const WORKTREE_SLUG_TITLE_RE = /^keep-[a-z0-9]{6,}$/i;

function folderLeafName(p) {
  const norm = normalizeFolderPath(p || "").replace(/\/+$/, "");
  if (!norm) return "";
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

export function cleanHarnessTitle(raw, { cwd = "", spaceFolder = "" } = {}) {
  let s = String(raw || "").replace(/[\r\n\t]+/g, " ").trim();
  if (!s) return "";
  for (let i = 0; i < 4; i++) {
    const next = s.replace(SPINNER_PREFIX_RE, "").replace(HARNESS_PREFIX_RE, "").trim();
    if (next === s) break;
    s = next;
  }
  s = s.replace(SPINNER_PREFIX_RE, "").trim();
  if (!s || /^\d+$/.test(s)) return "";
  if (GENERIC_SHELL_OR_AGENT_TITLE_RE.test(s) || USER_HOST_TITLE_RE.test(s) || WORKTREE_SLUG_TITLE_RE.test(s)) return "";
  if (/^(?:~|\/)[^\s]*$/.test(s)) return "";
  const cwdLeaf = folderLeafName(cwd);
  const spaceLeaf = folderLeafName(spaceFolder);
  if ((cwdLeaf && s === cwdLeaf) || (spaceLeaf && s === spaceLeaf)) return "";
  return s.length > 84 ? `${s.slice(0, 83)}…` : s;
}

function isAutoTabPlaceholder(tabName, spaceName = "") {
  const n = String(tabName || "").trim();
  if (!n) return true;
  if (/^\d+$/.test(n) || /^(?:Thread\s+\d+|New thread|keep-dormant)$/i.test(n) || WORKTREE_SLUG_TITLE_RE.test(n)) return true;
  if (/^[\u2800-\u28ff✓✔✕✖✗✘⚙\uFE0F●○◉◎◈◆◇⏳🔄◐◓◑◒•·▸▹*~]\s*/.test(n)) return true;
  if (spaceName && n === String(spaceName).trim()) return true;
  return false;
}

export function extractSessionTitleFromPane(panesOfTab = [], agentMap = null, { cwd = "", spaceFolder = "" } = {}) {
  for (const p of panesOfTab || []) {
    if (!p || p.mod || !p.terminal) continue;
    const effOpts = { cwd: p.cwd || cwd, spaceFolder };
    const ag = p.terminal && agentMap ? agentMap.get(p.terminal) : null;
    const agTitle = ag?.title ? cleanHarnessTitle(ag.title, effOpts) : "";
    if (agTitle) return agTitle;
    const paneTitle = p.title ? cleanHarnessTitle(p.title, effOpts) : "";
    if (paneTitle) return paneTitle;
  }
  return "";
}

function extractTitleFromJsonlLines(lines) {
  let custom = "";
  let firstUser = "";
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line[0] !== "{") continue;
    try {
      const obj = JSON.parse(line);
      if (obj.customTitle) {
        const ct = cleanHarnessTitle(obj.customTitle);
        if (ct) custom = ct;
      }
      if (obj.title && typeof obj.title === "string") {
        const t = cleanHarnessTitle(obj.title);
        if (t) custom = t;
      }
      if (obj.summary && typeof obj.summary === "string") {
        const sm = cleanHarnessTitle(obj.summary);
        if (sm) custom = sm;
      }
      if (!firstUser && obj.type === "user") {
        const content = obj.message?.content ?? obj.content;
        const txt = typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content.map((b) => b?.text || "").join(" ")
            : "";
        const cleaned = txt.replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, " ").trim();
        const cand = cleanHarnessTitle(cleaned);
        if (cand) firstUser = cand;
      }
      if (!firstUser && obj.type === "event_msg" && obj.payload?.type === "user_message" && obj.payload?.message) {
        const cand = cleanHarnessTitle(String(obj.payload.message));
        if (cand) firstUser = cand;
      }
    } catch {}
  }
  return custom || firstUser || "";
}

export async function readSessionJsonlTitle(agentKind, sessionFile, machine = null) {
  if (!sessionFile || agentKind === "shell") return "";
  try {
    let raw = "";
    if (!machine) {
      const txt = await fs.readFile(sessionFile, "utf8");
      raw = txt.slice(-65536);
    } else {
      const r = await exec("sh", ["-c", 'tail -n 60 -- "$1" 2>/dev/null', "sh", sessionFile], { on: machine, timeout: 3500 }).catch(() => null);
      if (r?.code === 0) raw = r.stdout || "";
    }
    if (!raw) return "";
    return extractTitleFromJsonlLines(raw.split("\n"));
  } catch {
    return "";
  }
}

export function resetAutoTitle(tabId) {
  if (!tabId) return null;
  const sp = spaces().find((x) => x.tabs?.some((tb) => tb.id === tabId));
  const tab = sp?.tabs?.find((tb) => tb.id === tabId);
  const tabPanes = panes().filter((p) => p.tab === tabId);
  const agentMap = new Map(agents().map((a) => [a.address, a]));
  const liveTitle = extractSessionTitleFromPane(tabPanes, agentMap, {
    cwd: sp?.folder || "",
    spaceFolder: sp?.folder || "",
  });
  mutateState((draft) => {
    const m = draft.threads[tabId];
    if (!m) return;
    m.titleSource = "auto";
    m._lastSeenTabName = tab?.named ? tab.name || "" : "";
    m.title =
      liveTitle ||
      m.jsonlTitle ||
      (sp?.name && sp.name !== "No project" ? sp.name : null) ||
      (tab?.name && tab.name !== String(tab?.index) ? tab.name : `Thread ${tab?.index || 1}`);
    m.updatedAt = Date.now();
  });
  const machine = getTabMachine(tabId);
  enqueueDaemonMutation({
    method: "thread.rename",
    params: { ...toRpcTargetParams(resolveDaemonTarget(machine)), tab_id: wireTabIdForMachine(tabId, machine), title: null },
    threadKey: tabId,
    patch: { titleSource: "auto" },
  });
  showToast(t("toast.titleAutoRestored"));
  return getState().threads[tabId] || null;
}

export function classifyThread(tab, space, meta, settings, st, panesOfTab, termMap, nowMs = Date.now(), agentMap = null, cArg = null) {
  const c = cArg || C();
  const { status: liveStatus, agentKind: liveAgent, maxTurn } = pickHighestStatus(panesOfTab, termMap, agentMap, tab);
  const agentKind = meta?.snapshot?.agent || liveAgent || detectAgentKind(panesOfTab[0]?.program) || "shell";
  const agent = agentMeta(agentKind, c);
  const machine = space?.machine ?? meta?.snapshot?.machine ?? null;
  const leadPane = panesOfTab[0] || null;
  const cwd = meta?.snapshot?.cwd || leadPane?.cwd || space?.folder || "";
  const gitInfo =
    st.gitCache?.[locKey(machine, cwd)] ||
    st.gitCache?.[locKey(machine, space?.folder)] ||
    st.gitCache?.[cwd] ||
    st.gitCache?.[space?.folder] ||
    null;
  const branch = meta?.snapshot?.branch || leadPane?.branch || gitInfo?.branch || null;
  const pr = branch
    ? st.prCache?.[prCacheKey(machine, gitInfo?.root || cwd, branch)] ||
      st.prCache?.[`${gitInfo?.root || cwd}:${branch}`] ||
      null
    : null;

  const hasLiveTermPane = panesOfTab.some((p) => p.terminal && termMap?.get(p.terminal)?.state !== "finished");
  const hasDormantPane = panesOfTab.some((p) => p.mod === "keep-dormant" || p.mod === "t3-dormant");
  const isUnloaded = !hasLiveTermPane && (Boolean(meta?.unloaded) || hasDormantPane);
  const settled = Boolean(meta?.settled);
  const pinned = meta?.pinnedAt != null;
  const archived = meta?.archivedAt != null;
  const snoozedActive = meta?.snoozedUntil != null && meta.snoozedUntil > nowMs && !meta?.wokeFromSnooze;
  const wokeFromSnooze = Boolean(meta?.wokeFromSnooze);

  const isBlocked = liveStatus === "pending_approval" || liveStatus === "awaiting_input";
  const isWorkingNow = liveStatus === "working";

  // Frame-0 instant transitions: working/blocked immediately unsettle or wake without waiting for background ticks
  const settledSameRun =
    Boolean(meta?.settledWhileWorking) &&
    ((isWorkingNow && meta?.lastStatus === "working") || (isBlocked && meta?.lastStatus === liveStatus)) &&
    !(tab?.working_since && meta?.settledAt && tab.working_since > meta.settledAt);
  const autoUnsettleNow = settled && !settledSameRun && (isWorkingNow || isBlocked);
  const effectiveSettled = settled && !autoUnsettleNow;
  const autoWakeNow = snoozedActive && (isWorkingNow || isBlocked || liveStatus === "failed");
  const effectiveSnoozed = snoozedActive && !autoWakeNow;
  const effectiveWoke = wokeFromSnooze || autoWakeNow;

  // Asymmetric hysteresis: 0ms entering working, workingHysteresisMs when leaving working -> idle/completed
  const justLeftWorking = meta?.lastStatus === "working" && !isWorkingNow;
  const withinHysteresis =
    !isWorkingNow &&
    !isBlocked &&
    liveStatus !== "failed" &&
    liveStatus !== "plan_ready" &&
    !effectiveSettled &&
    !pinned &&
    !effectiveSnoozed &&
    (justLeftWorking || (meta?.workingLeftAt != null && nowMs - meta.workingLeftAt < settings.workingHysteresisMs));

  const unread =
    !effectiveSettled &&
    (Boolean(meta?.unread) || (maxTurn > (meta?.seenTurn ?? 0) && !tab?.active && !isWorkingNow));

  let badge = null;
  if (liveStatus === "pending_approval") {
    badge = { id: "pending_approval", label: t("badge.pendingApproval"), color: c.blocked, bg: c.blockedSurface, dot: true };
  } else if (liveStatus === "awaiting_input") {
    badge = { id: "awaiting_input", label: t("badge.awaitingInput"), color: c.indigo, bg: c.indigoSurface, dot: true };
  } else if (isWorkingNow) {
    badge = { id: "working", label: t("badge.working"), color: c.working, bg: c.workingSurface, dot: true, pulse: true };
  } else if (liveStatus === "failed") {
    badge = { id: "failed", label: t("badge.failed"), color: c.error, bg: c.errorSurface, dot: true };
  } else if (liveStatus === "plan_ready") {
    badge = { id: "plan_ready", label: t("badge.planReady"), color: c.violet, bg: c.violetSurface, dot: true };
  } else if (liveStatus === "completed" || unread) {
    badge = { id: "completed", label: t("badge.completed"), color: c.done, bg: c.doneSurface, dot: true };
  } else if (isUnloaded) {
    badge = { id: "sleeping", label: t("badge.sleeping"), color: c.dim, bg: c.sleepingSurface, dot: false };
  }

  let shelf = "active";
  if (archived) shelf = "archived";
  else if (effectiveSnoozed) shelf = "snoozed";
  else if (effectiveSettled) shelf = "settled";
  else if (pinned) shelf = "pinned";
  else if (!settings.boringSidebarEnabled && settings.sidebarWorkingShelfEnabled && (isWorkingNow || withinHysteresis)) shelf = "working";

  const isScratch = Boolean(
    isScratchFolder(cwd, settings, machine) ||
    isScratchFolder(space?.folder, settings, machine) ||
    (isHomeFolder(cwd) && !gitInfo?.isGit && !gitInfo?.commonDir) ||
    (isHomeFolder(space?.folder) && !gitInfo?.isGit && !gitInfo?.commonDir) ||
    space?.name === "No project" ||
    meta?.snapshot?.isScratch
  );
  const isWorktree = Boolean(gitInfo?.isWorktree);
  const machineLabel = machine || getLocalHostLabel();
  const workingSince = meta?.workingSince || tab?.working_since || null;

  const isManualTitle = meta?.titleSource === "manual";
  const liveSessionTitle = isManualTitle
    ? ""
    : extractSessionTitleFromPane(panesOfTab, agentMap, { cwd: cwd || space?.folder || "", spaceFolder: space?.folder || "" });
  const title = isManualTitle
    ? (tab?.named ? tab.name : "") || meta?.title || "Thread"
    : agentKind === "agy"
      ? meta?.jsonlTitle ||
        liveSessionTitle ||
        (tab?.named && tab.name && !isAutoTabPlaceholder(tab.name, space?.name) ? tab.name : "") ||
        (meta?.title && !isAutoTabPlaceholder(meta.title, space?.name) ? meta.title : "") ||
        (space?.name && space.name !== "No project" ? `${space.name}` : "") ||
        (tab?.name && tab.name !== String(tab?.index) ? tab.name : `Thread ${tab?.index || 1}`)
      : liveSessionTitle ||
        meta?.jsonlTitle ||
        (tab?.named && tab.name && !isAutoTabPlaceholder(tab.name, space?.name) ? tab.name : "") ||
        (meta?.title && !isAutoTabPlaceholder(meta.title, space?.name) ? meta.title : "") ||
        (space?.name && space.name !== "No project" ? `${space.name}` : "") ||
        (tab?.name && tab.name !== String(tab?.index) ? tab.name : `Thread ${tab?.index || 1}`);

  const baseItem = {
    tabId: tab?.id || meta?.id,
    spaceId: space?.id || meta?.spaceId,
    machine,
    machineLabel,
    space,
    tab,
    meta: meta || {},
    title,
    agentKind,
    agent,
    cwd,
    branch,
    gitInfo,
    isScratch,
    isWorktree,
    pr,
    panes: panesOfTab,
    isUnloaded,
    settled: effectiveSettled,
    settledAt: effectiveSettled ? meta?.settledAt || null : null,
    pinned,
    pinnedAt: meta?.pinnedAt || null,
    archived,
    archivedAt: meta?.archivedAt || null,
    snoozedActive: effectiveSnoozed,
    snoozedUntil: effectiveSnoozed ? meta?.snoozedUntil || null : null,
    wokeFromSnooze: effectiveWoke,
    isWorkingNow,
    withinHysteresis,
    workingSince,
    isBlocked,
    unread,
    liveStatus,
    badge,
    shelf,
    createdAt: meta?.createdAt || nowMs,
    updatedAt: meta?.updatedAt || meta?.lastActivityAt || nowMs,
    lastActivityAt: meta?.lastActivityAt || nowMs,
  };
  baseItem.twoLine = isTwoLineCard(baseItem);
  return baseItem;
}

// =========================================================================
// Effective Worktree & Settled Cleanup Rules (Global + Project Override)
// =========================================================================

export function resolveCleanupRule(settings, projectKey) {
  const globalRule = settings.worktreeCleanup || DEFAULT_WORKTREE_CLEANUP;
  const ov = settings.projectCleanupOverrides?.[projectKey];
  if (!ov || ov.mode === "inherit") return globalRule;
  if (ov.mode === "off") return { ...globalRule, mode: "off" };
  return { ...globalRule, ...ov, mode: "custom" };
}

export function isCleanupRuleActive(rule) {
  if (!rule || rule.mode === "off") return false;
  return (
    rule.worktreeOnDelete ||
    rule.worktreeOnMerge ||
    rule.worktreeAfterDays !== null ||
    rule.worktreeSettledAfterDays !== null ||
    rule.worktreeUnchanged
  );
}

// =========================================================================
// Thread State Machine Actions (Settle, Unsettle, Snooze, Pin, Archive, Delete)
// =========================================================================

function getTabMachine(tabId) {
  const sp = spaces().find((s) => s.tabs?.some((t) => t.id === tabId));
  if (sp?.machine) return sp.machine;
  const st = getState();
  const fromMeta = lookupThreadMeta(st.threads, tabId)?.snapshot?.machine ?? sp?.machine ?? null;
  if (fromMeta) return fromMeta;
  if (typeof tabId === "string") {
    const idx = tabId.indexOf("/");
    if (idx > 0) return tabId.slice(0, idx);
  }
  return null;
}

export function pinThread(tabId) {
  const now = Date.now();
  const machine = getTabMachine(tabId);
  const ms = getMachineSettings(machine);
  mutateState((st) => {
    const m = st.threads[tabId] || { id: tabId, createdAt: now };
    m.pinnedAt = now;
    m.snoozedUntil = null;
    m.snoozedAt = null;
    m.wokeFromSnooze = false;
    m.settled = false;
    m.settledAt = null;
    m.settledReason = null;
    m.settledWhileWorking = false;
    m.updatedAt = now;
    st.threads[tabId] = m;
  });
  run("tab.unsettle", { id: tabId });
  enqueueDaemonMutation({
    method: "thread.pin",
    params: { ...toRpcTargetParams(resolveDaemonTarget(machine)), tab_id: wireTabIdForMachine(tabId, machine), pinned: true },
    threadKey: tabId,
    dedupeKey: `pin:${tabId}`,
    patch: {
      pinnedAt: now,
      snoozedUntil: null,
      snoozedAt: null,
      wokeFromSnooze: false,
      settled: false,
      settledAt: null,
      settledReason: null,
      settledWhileWorking: false,
    },
  });
  const m = getState().threads[tabId];
  if (m?.unloaded && ms.autoResumeOnUnsettle) {
    resumeThread(tabId);
  }
}

export function unpinThread(tabId, skipConfirm = false) {
  const s = getSettings();
  if (s.confirmThreadUnpin && !skipConfirm) {
    openConfirmDialog({
      title: t("confirm.unpinTitle"),
      message: t("confirm.unpinMsg"),
      confirmLabel: t("common.unpin"),
      action: { type: "unpin", tabId },
    });
    return;
  }
  const machine = getTabMachine(tabId);
  mutateState((st) => {
    const m = st.threads[tabId];
    if (m) {
      m.pinnedAt = null;
      m.updatedAt = Date.now();
    }
  });
  enqueueDaemonMutation({
    method: "thread.pin",
    params: { ...toRpcTargetParams(resolveDaemonTarget(machine)), tab_id: wireTabIdForMachine(tabId, machine), pinned: false },
    threadKey: tabId,
    dedupeKey: `pin:${tabId}`,
    patch: { pinnedAt: null },
  });
}

export function settleThread(tabId, reason = "manual") {
  const now = Date.now();
  const machine = getTabMachine(tabId);
  const tabPanes = panes().filter((p) => p.tab === tabId);
  const termMap = new Map(terminals().map((t) => [t.address, t]));
  const agentMap = new Map(agents().map((a) => [a.address, a]));
  const { status, maxTurn } = pickHighestStatus(tabPanes, termMap, agentMap, null);
  const isCurrentlyActive = status === "working" || status === "pending_approval" || status === "awaiting_input";
  let nextLastTurn = maxTurn || 0;
  let nextSeenTurn = maxTurn || 0;
  mutateState((st) => {
    const m = st.threads[tabId] || { id: tabId, createdAt: now };
    m.settled = true;
    m.settledAt = now;
    m.settledReason = reason;
    m.settledWhileWorking = isCurrentlyActive;
    if (status && status !== "idle") m.lastStatus = status;
    m.lastTurn = Math.max(m.lastTurn || 0, maxTurn || 0);
    m.seenTurn = Math.max(m.seenTurn || 0, m.lastTurn || 0);
    m.unread = false;
    m.snoozedUntil = null;
    m.snoozedAt = null;
    m.wokeFromSnooze = false;
    m.pinnedAt = null;
    m.updatedAt = now;
    nextLastTurn = m.lastTurn;
    nextSeenTurn = m.seenTurn;
    st.threads[tabId] = m;
  });
  const activeTab = focused()?.tab;
  if (tabId && tabId !== activeTab) {
    run("tab.settle", { id: tabId });
  }
  enqueueDaemonMutation({
    method: "thread.settle",
    params: { ...toRpcTargetParams(resolveDaemonTarget(machine)), tab_id: wireTabIdForMachine(tabId, machine), settled: true, reason },
    threadKey: tabId,
    dedupeKey: `settle:${tabId}`,
    patch: {
      settled: true,
      settledAt: now,
      settledReason: reason,
      settledWhileWorking: isCurrentlyActive,
      ...(status && status !== "idle" ? { lastStatus: status } : {}),
      lastTurn: nextLastTurn,
      seenTurn: nextSeenTurn,
      unread: false,
      snoozedUntil: null,
      snoozedAt: null,
      wokeFromSnooze: false,
      pinnedAt: null,
    },
  });
}

export function unsettleThread(tabId, { skipAutoResume = false } = {}) {
  const now = Date.now();
  const machine = getTabMachine(tabId);
  const ms = getMachineSettings(machine);
  let shouldResume = false;
  mutateState((st) => {
    const m = st.threads[tabId] || { id: tabId, createdAt: now };
    m.settled = false;
    m.settledAt = null;
    m.settledReason = null;
    m.settledWhileWorking = false;
    m.updatedAt = now;
    st.threads[tabId] = m;
    shouldResume = !skipAutoResume && Boolean(m.unloaded && ms.autoResumeOnUnsettle);
  });
  run("tab.unsettle", { id: tabId });
  enqueueDaemonMutation({
    method: "thread.settle",
    params: { ...toRpcTargetParams(resolveDaemonTarget(machine)), tab_id: wireTabIdForMachine(tabId, machine), settled: false, reason: null },
    threadKey: tabId,
    dedupeKey: `settle:${tabId}`,
    patch: { settled: false, settledAt: null, settledReason: null, settledWhileWorking: false },
  });
  if (shouldResume) {
    resumeThread(tabId);
  }
}

export function snoozeThread(tabId, untilMs) {
  const now = Date.now();
  const machine = getTabMachine(tabId);
  const ms = getMachineSettings(machine);
  mutateState((st) => {
    const m = st.threads[tabId] || { id: tabId, createdAt: now };
    m.snoozedUntil = untilMs;
    m.snoozedAt = now;
    m.wokeFromSnooze = false;
    m.settled = false;
    m.settledAt = null;
    m.settledWhileWorking = false;
    m.pinnedAt = null;
    m.updatedAt = now;
    st.threads[tabId] = m;
  });
  run("tab.settle", { id: tabId });
  enqueueDaemonMutation({
    method: "thread.snooze",
    params: { ...toRpcTargetParams(resolveDaemonTarget(machine)), tab_id: wireTabIdForMachine(tabId, machine), until_ms: untilMs },
    threadKey: tabId,
    dedupeKey: `snooze:${tabId}`,
    patch: {
      snoozedUntil: untilMs,
      snoozedAt: now,
      wokeFromSnooze: false,
      settled: false,
      settledAt: null,
      settledWhileWorking: false,
      pinnedAt: null,
    },
  });
  if (ms.unloadSnoozedWhenIdle) {
    unloadThread(tabId);
  }
}

export function wakeThread(tabId) {
  const now = Date.now();
  const machine = getTabMachine(tabId);
  const ms = getMachineSettings(machine);
  let shouldResume = false;
  mutateState((st) => {
    const m = st.threads[tabId] || { id: tabId, createdAt: now };
    m.snoozedUntil = null;
    m.snoozedAt = null;
    m.wokeFromSnooze = false;
    m.settled = false;
    m.settledAt = null;
    m.settledReason = null;
    m.settledWhileWorking = false;
    m.updatedAt = now;
    st.threads[tabId] = m;
    shouldResume = Boolean(m.unloaded && ms.autoResumeOnUnsettle);
  });
  run("tab.unsettle", { id: tabId });
  enqueueDaemonMutation({
    method: "thread.wake",
    params: { ...toRpcTargetParams(resolveDaemonTarget(machine)), tab_id: wireTabIdForMachine(tabId, machine) },
    threadKey: tabId,
    dedupeKey: `snooze:${tabId}`,
    patch: {
      snoozedUntil: null,
      snoozedAt: null,
      wokeFromSnooze: false,
      settled: false,
      settledAt: null,
      settledReason: null,
      settledWhileWorking: false,
    },
  });
  if (shouldResume) resumeThread(tabId);
}

export function dismissWoke(tabId) {
  const machine = getTabMachine(tabId);
  mutateState((st) => {
    if (st.threads[tabId]) st.threads[tabId].wokeFromSnooze = false;
  });
  enqueueDaemonMutation({
    method: "thread.dismiss_woke",
    params: { ...toRpcTargetParams(resolveDaemonTarget(machine)), tab_id: wireTabIdForMachine(tabId, machine) },
    threadKey: tabId,
    dedupeKey: `dismiss_woke:${tabId}`,
    patch: { wokeFromSnooze: false },
  });
}

export function markUnread(tabId, unread = true) {
  const machine = getTabMachine(tabId);
  let nextSeenTurn = undefined;
  mutateState((st) => {
    const m = st.threads[tabId] || { id: tabId, createdAt: Date.now() };
    m.unread = unread;
    if (!unread) {
      m.seenTurn = m.lastTurn || 0;
      nextSeenTurn = m.seenTurn;
    }
    st.threads[tabId] = m;
  });
  enqueueDaemonMutation({
    method: "thread.mark_unread",
    params: { ...toRpcTargetParams(resolveDaemonTarget(machine)), tab_id: wireTabIdForMachine(tabId, machine), unread },
    threadKey: tabId,
    dedupeKey: `mark_unread:${tabId}`,
    patch: unread ? { unread: true } : { unread: false, ...(nextSeenTurn !== undefined ? { seenTurn: nextSeenTurn } : {}) },
  });
}

export function archiveThread(tabId, skipConfirm = false) {
  const s = getSettings();
  const liveWorking = panes().some((p) => p.tab === tabId && (p.status === "working" || p.status === "blocked"));
  if (liveWorking) {
    notify({ title: t("notify.cannotArchiveTitle"), body: t("notify.cannotArchiveBody"), level: "warning" });
    return;
  }
  if (s.confirmThreadArchive && !skipConfirm) {
    openConfirmDialog({
      title: t("confirm.archiveTitle"),
      message: t("confirm.archiveMsg"),
      confirmLabel: t("confirm.archiveBtn"),
      action: { type: "archive", tabId },
    });
    return;
  }
  const machine = getTabMachine(tabId);
  const now = Date.now();
  let nextSettledAt = now;
  let nextSeenTurn = 0;
  mutateState((st) => {
    const m = st.threads[tabId] || { id: tabId, createdAt: now };
    m.archivedAt = now;
    m.settled = true;
    m.settledAt = m.settledAt || now;
    m.unread = false;
    m.seenTurn = Math.max(m.seenTurn || 0, m.lastTurn || 0);
    m.pinnedAt = null;
    m.snoozedUntil = null;
    m.updatedAt = now;
    nextSettledAt = m.settledAt;
    nextSeenTurn = m.seenTurn;
    st.threads[tabId] = m;
  });
  enqueueDaemonMutation({
    method: "thread.archive",
    params: { ...toRpcTargetParams(resolveDaemonTarget(machine)), tab_id: wireTabIdForMachine(tabId, machine), archived: true },
    threadKey: tabId,
    dedupeKey: `archive:${tabId}`,
    patch: {
      archivedAt: now,
      settled: true,
      settledAt: nextSettledAt,
      unread: false,
      seenTurn: nextSeenTurn,
      pinnedAt: null,
      snoozedUntil: null,
    },
  });
  unloadThread(tabId, true);
}

export function unarchiveThread(tabId) {
  const machine = getTabMachine(tabId);
  mutateState((st) => {
    const m = st.threads[tabId];
    if (m) {
      m.archivedAt = null;
      m.settled = false;
      m.settledAt = null;
      m.updatedAt = Date.now();
    }
  });
  run("tab.unsettle", { id: tabId });
  enqueueDaemonMutation({
    method: "thread.archive",
    params: { ...toRpcTargetParams(resolveDaemonTarget(machine)), tab_id: wireTabIdForMachine(tabId, machine), archived: false },
    threadKey: tabId,
    dedupeKey: `archive:${tabId}`,
    patch: { archivedAt: null, settled: false, settledAt: null },
  });
}

export async function deleteThread(tabId, skipConfirm = false) {
  const s = getSettings();
  if (s.confirmThreadDelete && !skipConfirm) {
    openConfirmDialog({
      title: t("confirm.deleteTitle"),
      message: t("confirm.deleteMsg"),
      confirmLabel: t("common.delete"),
      destructive: true,
      action: { type: "delete", tabId },
    });
    return;
  }
  const st = getState();
  const m = st.threads[tabId];
  const spaceObj = spaces().find((sp) => sp.tabs?.some((t) => t.id === tabId));
  const machine = spaceObj?.machine ?? m?.snapshot?.machine ?? null;
  const termIds = panes().filter((p) => p.tab === tabId && p.terminal).map((p) => p.terminal);
  let daemonHandled = false;
  try {
    const res = await sendDaemonRpc((c) => c.deleteThread(wireTabIdForMachine(tabId, machine), resolveDaemonTarget(machine)));
    if (res && typeof res === "object") daemonHandled = true;
  } catch {}
  if (spaceObj && spaceObj.tabs.length <= 1) {
    run("space.close", { id: spaceObj.id, confirmed: true });
  } else {
    run("tab.close", { id: tabId, confirmed: true });
  }
  if (!daemonHandled) {
    for (const tid of termIds) {
      await hc(["kill", tid]).catch(() => {});
      await hc(["rm", tid]).catch(() => {});
    }
  }
  mutateState((draft) => {
    delete draft.threads[tabId];
    if (draft.ui.viewingSettledTab === tabId) draft.ui.viewingSettledTab = null;
  });
}

export function selectThread(tabId) {
  const st = getState();
  const meta = st.threads[tabId];
  const machine = getTabMachine(tabId);
  const seenTurn = meta?.lastTurn || 0;
  const needsMarkSeen = Boolean(meta && (meta.unread || (meta.seenTurn || 0) < seenTurn));
  const nextViewing = meta?.settled ? tabId : null;
  if ((st.ui?.viewingSettledTab || null) !== nextViewing || needsMarkSeen) {
    mutateState((draft) => {
      draft.ui.viewingSettledTab = nextViewing;
      if (needsMarkSeen && draft.threads[tabId]) {
        draft.threads[tabId].unread = false;
        draft.threads[tabId].seenTurn = Math.max(draft.threads[tabId].seenTurn || 0, seenTurn);
      }
    });
  }
  run("tab.select", { id: tabId });
  if (needsMarkSeen) {
    enqueueDaemonMutation({
      method: "thread.mark_seen",
      params: { ...toRpcTargetParams(resolveDaemonTarget(machine)), tab_id: wireTabIdForMachine(tabId, machine), seen_turn: seenTurn },
      threadKey: tabId,
      patch: { unread: false, seenTurn },
      dedupeKey: `mark_seen:${tabId}`,
    });
  }
}

// =========================================================================
// Memory Unload & Exact Session Resume
// =========================================================================

export async function unloadThread(tabId, forceAllowActive = false) {
  const st = getState();
  const meta = st.threads[tabId];
  const tabPanes = panes().filter((p) => p.tab === tabId);
  const termPanes = tabPanes.filter((p) => p.terminal);
  if (termPanes.length === 0) return false;
  if (meta?.unloading) return false;

  const termMap = new Map(terminals().map((t) => [t.address, t]));
  for (const p of termPanes) {
    const t = termMap.get(p.terminal);
    const s = normalizePaneStatus(p, t);
    if (s === "working" || s === "pending_approval" || s === "awaiting_input") return false;
  }

  mutateState((draft) => {
    const m = draft.threads[tabId] || { id: tabId, createdAt: Date.now() };
    m.unloading = true;
    draft.threads[tabId] = m;
  });

  const spaceObj = spaces().find((sp) => sp.tabs?.some((t) => t.id === tabId));
  const machine = spaceObj?.machine ?? meta?.snapshot?.machine ?? null;

  try {
    const res = await sendDaemonRpc((c) =>
      c.unloadThread(wireTabIdForMachine(tabId, machine), forceAllowActive, resolveDaemonTarget(machine))
    );
    if (res && typeof res === "object" && "unloaded" in res) {
      mutateState((draft) => {
        const nextThread = res.thread
          ? { ...res.thread, id: tabId, snapshot: res.thread.snapshot ? { ...res.thread.snapshot, machine } : res.thread.snapshot, unloading: false }
          : draft.threads[tabId];
        if (nextThread) {
          nextThread.unloading = false;
          draft.threads[tabId] = nextThread;
        }
      });
      if (res.unloaded) reconcileDormantPanes();
      return Boolean(res.unloaded);
    }
  } catch (e) {
    if (e?.code !== "daemon_offline" && e?.code !== "connect_failed" && e?.code !== "disconnected") {
      mutateState((draft) => {
        if (draft.threads[tabId]) draft.threads[tabId].unloading = false;
      });
      return false;
    }
  }

  // Offline / unit-test fallback when daemon is unavailable
  try {
    const leadPane = termPanes[0];
    const leadTerm = termMap.get(leadPane.terminal);
    const hcGet = await hc(["get", leadPane.terminal, "--json"]).catch(() => null);
    let hcDetail = {};
    if (hcGet?.code === 0) {
      try { hcDetail = JSON.parse(hcGet.stdout); } catch {}
    }
    const labels = { ...(leadTerm?.labels || {}), ...(hcDetail.labels || {}) };
    const cwd = leadPane.cwd || hcDetail.cwd || spaceObj?.folder || (machine ? "~" : home());
    const gitCached = st.gitCache?.[locKey(machine, cwd)] || st.gitCache?.[cwd] || null;
    const branch = leadPane.branch || gitCached?.branch || null;
    const agentKind =
      detectAgentKind(labels["keep.agent"]) ||
      detectAgentKind(leadPane.program) ||
      detectAgentKind(leadPane.app) ||
      detectAgentKind(hcDetail.agent) ||
      "shell";
    const snapshot = {
      agent: agentKind,
      machine,
      sessionId: labels["keep.session_id"] || "",
      sessionFile: labels["keep.session_file"] || "",
      sessionFileExists: false,
      cwd,
      branch,
      isScratch: Boolean(isScratchFolder(cwd, null, machine) || spaceObj?.name === "No project" || meta?.snapshot?.isScratch),
      title: meta?.title || leadPane.title || spaceObj?.name || "Thread",
      capturedAt: Date.now(),
      previewLines: [],
    };
    if (!tabPanes.some((p) => p.mod === "keep-dormant")) {
      run("pane.split", {
        direction: "right",
        pane: leadPane.pane,
        mod: "keep-dormant",
        props: { tabId, snapshot },
      });
    }
    for (const tp of termPanes) {
      if (tp.terminal) {
        await hc(["kill", tp.terminal]).catch(() => {});
        await hc(["rm", tp.terminal]).catch(() => {});
      }
    }
    mutateState((draft) => {
      const m = draft.threads[tabId] || { id: tabId, createdAt: Date.now() };
      m.snapshot = snapshot;
      m.unloaded = true;
      m.unloadedAt = Date.now();
      m.dormantPaneSynced = false;
      m.unloading = false;
      draft.threads[tabId] = m;
    });
    return true;
  } catch {
    mutateState((draft) => {
      if (draft.threads[tabId]) draft.threads[tabId].unloading = false;
    });
    return false;
  }
}

export function buildResumeCommand(snapshot) {
  const agent = snapshot?.agent || "shell";
  const sid = snapshot?.sessionId || "";
  const sfile = snapshot?.sessionFile || "";
  const isRemote = Boolean(snapshot?.machine);
  const cwd = snapshot?.cwd || (isRemote ? "~" : home());

  if (isRemote) {
    const prep = 'd="$1"; shift; case "$d" in ""|"~") d="$HOME" ;; "~"/*) d="$HOME/${d#?/}" ;; esac; cd -- "$d" 2>/dev/null || true';
    if (agent === "claude") {
      const runClause = sid
        ? 'p="$HOME/.config/herdr-app/agent-hooks/claude-plugin"; if [ -d "$p" ]; then claude --plugin-dir "$p" --resume "$1"; else claude --resume "$1"; fi'
        : 'p="$HOME/.config/herdr-app/agent-hooks/claude-plugin"; if [ -d "$p" ]; then claude --plugin-dir "$p"; else claude; fi';
      const args = sid ? [cwd, sid] : [cwd];
      return ["sh", "-lc", `${prep}; ${runClause}; exec "\${SHELL:-/bin/sh}" -l`, "sh", ...args];
    }
    let remoteArgv = null;
    if (agent === "agy") remoteArgv = sid ? ["agy", "--conversation", sid] : ["agy", "--continue"];
    else if (agent === "codex") remoteArgv = sid ? ["codex", "--no-daemon", "resume", sid] : ["codex", "--no-daemon"];
    else if (agent === "omp") remoteArgv = snapshot?.sessionFileExists && sfile ? ["omp", `--resume=${sfile}`] : ["omp"];
    else if (agent === "omo") remoteArgv = snapshot?.sessionFileExists && sfile ? ["omo", "--session", sfile] : ["omo"];

    if (remoteArgv) {
      return ["sh", "-lc", `${prep}; "$@"; exec "\${SHELL:-/bin/sh}" -l`, "sh", cwd, ...remoteArgv];
    }
    return ["sh", "-lc", `${prep}; exec "\${SHELL:-/bin/sh}" -l`, "sh", cwd];
  }

  let agentArgv = null;
  if (agent === "agy") {
    agentArgv = sid ? ["agy", "--conversation", sid] : ["agy", "--continue"];
  } else if (agent === "claude") {
    const pluginDir = getClaudePluginDir();
    agentArgv = sid
      ? ["claude", "--plugin-dir", pluginDir, "--resume", sid]
      : ["claude", "--plugin-dir", pluginDir];
  } else if (agent === "codex") {
    agentArgv = sid ? ["codex", "--no-daemon", "resume", sid] : ["codex", "--no-daemon"];
  } else if (agent === "omp") {
    const target = snapshot?.sessionFileExists && sfile ? sfile : null;
    agentArgv = target ? ["omp", `--resume=${target}`] : ["omp"];
  } else if (agent === "omo") {
    const target = snapshot?.sessionFileExists && sfile ? sfile : null;
    agentArgv = target ? ["omo", "--session", target] : ["omo"];
  }

  if (hostWindow()?.platform === "windows") {
    const psQuote = (v) => `'${String(v ?? "").replace(/'/g, "''")}'`;
    const cdStmt = `Set-Location -LiteralPath ${psQuote(cwd)} -ErrorAction SilentlyContinue`;
    const script = agentArgv && agentArgv.length > 0
      ? `${cdStmt}; & ${agentArgv.map(psQuote).join(" ")}`
      : cdStmt;
    return ["powershell.exe", "-NoLogo", "-NoExit", "-Command", script];
  }

  // Wrap inside user's login interactive shell ($SHELL, falling back to /bin/sh) so exiting the agent drops to a clean shell instead of closing pane
  if (agentArgv) {
    return [
      "sh",
      "-c",
      's="${SHELL:-/bin/sh}"; case "$s" in */zsh|*/bash) exec "$s" -lic \'cd -- "$1" 2>/dev/null || true; shift; "$@"; exec "${SHELL:-/bin/sh}" -li\' "$s" "$@" ;; *) cd -- "$1" 2>/dev/null || true; shift; "$@"; exec "$s" -l ;; esac',
      "sh",
      cwd,
      ...agentArgv,
    ];
  }
  return [
    "sh",
    "-c",
    's="${SHELL:-/bin/sh}"; cd -- "$1" 2>/dev/null || true; case "$s" in */zsh|*/bash) exec "$s" -li ;; *) exec "$s" -l ;; esac',
    "sh",
    cwd,
  ];
}

export function resumeThread(tabId, fallbackSnapshot = null) {
  const st = getState();
  const meta = lookupThreadMeta(st.threads, tabId);
  const metaKey = meta?.id || tabId;
  const tabPanes = panes().filter((p) => p.tab === tabId || normalizeTabId(p.tab) === normalizeTabId(tabId));
  const termMap = new Map(terminals().map((t) => [t.address, t]));
  const hasLiveTerm = tabPanes.some((p) => p.terminal && termMap.get(p.terminal)?.state !== "finished");
  if (hasLiveTerm) {
    mutateState((draft) => {
      const dm = lookupThreadMeta(draft.threads, tabId);
      if (dm) {
        dm.unloaded = false;
        dm.resuming = null;
      }
    });
    return;
  }
  if (_resumingTabs.has(metaKey)) return;
  if (meta?.resuming && Date.now() - (meta.resuming.startedAt || 0) < 4000) return;

  const spFallback = spaces().find((sp) => sp.tabs?.some((tb) => tb.id === tabId || normalizeTabId(tb.id) === normalizeTabId(tabId)));
  const machine = meta?.snapshot?.machine ?? fallbackSnapshot?.machine ?? spFallback?.machine ?? null;
  const mergedSnapshot = {
    ...(fallbackSnapshot || {}),
    ...(meta?.snapshot || {}),
    cwd: meta?.snapshot?.cwd || fallbackSnapshot?.cwd || spFallback?.folder || "",
    machine,
    branch: meta?.snapshot?.branch || fallbackSnapshot?.branch || spFallback?.branch || null,
    title: meta?.snapshot?.title || meta?.title || fallbackSnapshot?.title || spFallback?.name || "Thread",
  };
  const dormant = tabPanes.find((p) => p.mod === "keep-dormant" || p.mod === "t3-dormant") || tabPanes[0];
  if (!dormant) return;

  _resumingTabs.add(metaKey);
  mutateState((draft) => {
    const m = draft.threads[metaKey] || { id: metaKey, createdAt: Date.now() };
    m.snapshot = { ...(m.snapshot || {}), ...mergedSnapshot };
    m.resuming = { dormantPane: dormant.pane, startedAt: Date.now() };
    m.unloaded = false;
    m.dormantPaneSynced = true;
    draft.threads[metaKey] = m;
  });

  const dStatus = getDaemonStatus();
  const canUseDaemon =
    !(typeof checking === "function" && checking()) &&
    (dStatus.status === "connected" || _daemonClient?.getStatus?.()?.status === "connected");
  if (canUseDaemon) {
    sendDaemonRpc((c) => c.resumeThread(wireTabIdForMachine(metaKey, machine), mergedSnapshot, resolveDaemonTarget(machine)))
      .then((res) => {
        const argv = Array.isArray(res?.argv) && res.argv.length > 0 ? res.argv : buildResumeCommand(mergedSnapshot);
        run("pane.split", {
          direction: "right",
          pane: dormant.pane,
          argv,
        });
      })
      .catch(() => {
        run("pane.split", {
          direction: "right",
          pane: dormant.pane,
          argv: buildResumeCommand(mergedSnapshot),
        });
      })
      .finally(() => {
        _resumingTabs.delete(metaKey);
      });
  } else {
    run("pane.split", {
      direction: "right",
      pane: dormant.pane,
      argv: buildResumeCommand(mergedSnapshot),
    });
    _resumingTabs.delete(metaKey);
  }
}

export async function runStorageCleanup({ force = false, machine = null } = {}) {
  if (typeof checking === "function" && checking()) return;
  const st = getState();
  if (st.cleanup?.running) return;
  const target = resolveDaemonTarget(machine);
  mutateState((draft) => {
    draft.cleanup.running = true;
  });
  try {
    const res = await sendDaemonRpc((c) => c.runCleanup(force, target));
    mutateState((draft) => {
      draft.cleanup = res && typeof res === "object" ? { ...res, running: false } : { ...draft.cleanup, running: false };
    });
  } catch {
    mutateState((draft) => {
      draft.cleanup.running = false;
    });
  }
}

export async function refreshGitInfo(folder, on = null, { force = false, deferCommit = false } = {}) {
  if (!folder || (typeof checking === "function" && checking())) return null;
  if (on && machines().find((m) => m.name === on)?.layout === "unavailable") return null;
  const k = locKey(on, folder);
  const cached = getState().gitCache?.[k];
  const now = Date.now();
  if (!force && cached && now - cached.checkedAt < 15000) return cached;
  const beforeAt = cached?.checkedAt || 0;
  try {
    const rpcRes = await sendDaemonRpc((c) => c.refreshGit([folder], force, resolveDaemonTarget(on)));
    let fresh = getState().gitCache?.[k];
    if ((!fresh || (fresh.checkedAt || 0) <= beforeAt) && Array.isArray(rpcRes?.git)) {
      const matched = rpcRes.git.find((rec) => rec?.cwd === folder);
      if (matched) {
        fresh = { ...matched, machine: on ?? matched.machine ?? null };
        if (!deferCommit) {
          mutateState((d) => {
            d.gitCache[k] = fresh;
          });
        }
      }
    }
    if (!fresh || (fresh.checkedAt || 0) <= beforeAt) {
      const snapRes = await sendDaemonRpc((c) => c.getSnapshot(resolveDaemonTarget(on) || { targetCore: "local" })).catch(() => null);
      const rawMap = snapRes?.snapshot?.git_cache || snapRes?.machines?.[snapRes?.local_core_id]?.git_cache || {};
      for (const rec of Object.values(rawMap)) {
        if (rec?.cwd === folder) {
          fresh = { ...rec, machine: on ?? rec.machine ?? null };
          break;
        }
      }
      if (fresh && !deferCommit) {
        mutateState((d) => {
          d.gitCache[k] = fresh;
        });
      }
    }
    return fresh || cached || null;
  } catch {
    return cached || null;
  }
}

// =========================================================================
// 100% Event-Driven State Reconciliation (0 polling intervals)
// + Exact Future-Deadline Scheduling & Coalesced Async Background Work
// =========================================================================

export function reconcileLiveStateSync() {
  const now = Date.now();
  const s = getSettings();
  const curState = getState();
  const allSpaces = spaces();
  const allPanes = panes();
  const allTerms = terminals();
  const allAgents = agents();
  const termMap = new Map(allTerms.map((t) => [t.address, t]));
  const agentMap = new Map(allAgents.map((a) => [a.address, a]));
  const panesByTab = new Map();
  for (const p of allPanes) {
    if (!p?.tab) continue;
    let arr = panesByTab.get(p.tab);
    if (!arr) {
      arr = [];
      panesByTab.set(p.tab, arr);
    }
    arr.push(p);
  }
  const activeFocused = focused();

  const liveTabIds = new Set();
  const pendingUpdates = [];
  const toWake = [];
  const toUnsettleHost = [];
  const finishedWorkingTabs = [];
  const toUnloadDue = [];
  const autoSettleDue = [];

  const hysteresisMs = Math.max(0, Number(s.workingHysteresisMs) ?? 2000);
  let nextDeadlineAt = null;
  const pushDeadline = (ts) => {
    if (ts != null && Number.isFinite(ts) && (nextDeadlineAt == null || ts < nextDeadlineAt)) {
      nextDeadlineAt = ts;
    }
  };

  for (const sp of allSpaces) {
    const spMs = getMachineSettings(sp.machine ?? null, s);
    const spGraceMs = Math.max(1, Number(spMs.unloadGraceSeconds) || 10) * 1000;
    for (const tab of sp.tabs || []) {
      liveTabIds.add(tab.id);
      const tabPanes = panesByTab.get(tab.id) || [];
      const { status, maxTurn, agentKind } = pickHighestStatus(tabPanes, termMap, agentMap, tab);
      const existing = curState.threads[tab.id];
      const livePaneTitle = extractSessionTitleFromPane(tabPanes, agentMap, {
        cwd: sp.folder,
        spaceFolder: sp.folder,
      });
      const curTabName = tab.named ? String(tab.name || "").trim() : "";

      let workingMeta = null;
      if (!existing) {
        const initManual = Boolean(curTabName && !isAutoTabPlaceholder(curTabName, sp.name));
        const initTitle = initManual
          ? curTabName
          : livePaneTitle ||
            (curTabName ? curTabName : sp.name && sp.name !== "No project" ? sp.name : `Thread ${tab.index}`);
        workingMeta = {
          id: tab.id,
          spaceId: sp.id,
          title: initTitle,
          titleSource: initManual ? "manual" : "auto",
          _lastSeenTabName: curTabName,
          jsonlTitle: "",
          jsonlTitleCheckedAt: 0,
          createdAt: now,
          updatedAt: now,
          lastActivityAt: tab.changed_at || now,
          lastStatus: status,
          workingSince: status === "working" ? tab.working_since || now : null,
          workingLeftAt: null,
          settled: Boolean(tab.settled),
          settledAt: tab.settled_at || (tab.settled ? now : null),
          settledReason: tab.settled ? "herdr" : null,
          settledWhileWorking: false,
          snoozedUntil: null,
          snoozedAt: null,
          wokeFromSnooze: false,
          pinnedAt: null,
          archivedAt: null,
          seenTurn: tab.active ? maxTurn : 0,
          lastTurn: maxTurn,
          unread: false,
          unloaded: false,
          snapshot: null,
        };
        pendingUpdates.push({ tabId: tab.id, meta: workingMeta });
      } else {
        const next = { ...existing };
        let dirty = false;

        if (next.spaceId !== sp.id) {
          next.spaceId = sp.id;
          dirty = true;
        }

        let titleSource = next.titleSource;
        if (!titleSource) {
          titleSource = curTabName && !isAutoTabPlaceholder(curTabName, sp.name) ? "manual" : "auto";
          next.titleSource = titleSource;
          dirty = true;
        }
        const prevSeenTab = next._lastSeenTabName;
        if (curTabName && prevSeenTab !== undefined && curTabName !== prevSeenTab && !isAutoTabPlaceholder(curTabName, sp.name)) {
          titleSource = "manual";
          next.titleSource = "manual";
          if (next.title !== curTabName) {
            next.title = curTabName;
          }
          next._lastSeenTabName = curTabName;
          dirty = true;
        } else if (prevSeenTab !== curTabName) {
          next._lastSeenTabName = curTabName;
          dirty = true;
        }

        if (titleSource === "manual") {
          if (curTabName && !isAutoTabPlaceholder(curTabName, sp.name) && next.title !== curTabName) {
            next.title = curTabName;
            dirty = true;
          }
        } else {
          const tabCwd = next.snapshot?.cwd || tabPanes.find((p) => p?.cwd)?.cwd || sp.folder || "";
          const cleanCachedJsonl = next.jsonlTitle
            ? cleanHarnessTitle(next.jsonlTitle, { cwd: tabCwd, spaceFolder: sp.folder })
            : "";
          if (next.jsonlTitle && cleanCachedJsonl !== next.jsonlTitle) {
            next.jsonlTitle = cleanCachedJsonl;
            if (!cleanCachedJsonl) next.jsonlTitleCheckedAt = 0;
            dirty = true;
          }
          const fallbackTitle =
            (curTabName && !isAutoTabPlaceholder(curTabName, sp.name) ? curTabName : "") ||
            (sp.name && sp.name !== "No project" ? sp.name : curTabName || `Thread ${tab.index}`);
          const isAgy = agentKind === "agy" || next.snapshot?.agent === "agy";
          const nextAutoTitle = isAgy
            ? next.jsonlTitle || livePaneTitle || fallbackTitle
            : livePaneTitle || next.jsonlTitle || fallbackTitle;
          if (nextAutoTitle && next.title !== nextAutoTitle) {
            next.title = nextAutoTitle;
            dirty = true;
          }
        }

        const prevStatus = existing.lastStatus;
        if (status === "working") {
          const effSince = existing.workingSince || tab.working_since || now;
          if (prevStatus !== "working" || !existing.workingSince || existing.workingLeftAt != null) {
            next.workingSince = effSince;
            next.workingLeftAt = null;
            next.lastActivityAt = now;
            next.updatedAt = now;
            dirty = true;
          }
        } else if (prevStatus === "working") {
          next.workingSince = null;
          next.workingLeftAt = now;
          next.lastActivityAt = now;
          next.updatedAt = now;
          dirty = true;
          finishedWorkingTabs.push(tab.id);
          pushDeadline(now + hysteresisMs);
        } else if (existing.workingLeftAt != null) {
          const expAt = existing.workingLeftAt + hysteresisMs;
          if (now >= expAt) {
            next.workingLeftAt = null;
            dirty = true;
          } else {
            pushDeadline(expAt);
          }
        }

        if (maxTurn > (next.lastTurn || 0)) {
          next.lastTurn = maxTurn;
          next.lastActivityAt = now;
          next.updatedAt = now;
          if (tab.active || next.settled) {
            next.seenTurn = maxTurn;
            if (next.settled) next.unread = false;
          } else {
            next.unread = true;
          }
          dirty = true;
        }
        if ((tab.active || next.settled) && next.unread) {
          next.unread = false;
          next.seenTurn = next.lastTurn || maxTurn;
          dirty = true;
        }

        if (next.snoozedUntil != null && !next.wokeFromSnooze) {
          const wakeByStatus = status === "working" || status === "pending_approval" || status === "awaiting_input" || status === "failed";
          const newTurnAfterSnooze = next.snoozedAt && next.lastActivityAt > next.snoozedAt + 1200 && maxTurn > (next.seenTurn || 0);
          if (now >= next.snoozedUntil || wakeByStatus || newTurnAfterSnooze) {
            next.snoozedUntil = null;
            next.snoozedAt = null;
            next.wokeFromSnooze = true;
            next.settled = false;
            next.settledAt = null;
            next.settledWhileWorking = false;
            next.updatedAt = now;
            dirty = true;
            toWake.push(tab.id);
          } else {
            pushDeadline(next.snoozedUntil);
          }
        }

        // Asymmetric auto-unsettle: entering working / blocked auto-unsettles unless settled mid-turn
        const isActiveSignal = status === "working" || status === "pending_approval" || status === "awaiting_input";
        const newWorkingSession = Boolean(status === "working" && tab.working_since && next.settledAt && tab.working_since > next.settledAt);
        const stillSameSettledRun = Boolean(
          next.settledWhileWorking &&
          isActiveSignal &&
          next.lastStatus === status &&
          !newWorkingSession
        );
        if (next.settled && !stillSameSettledRun && isActiveSignal) {
          next.settled = false;
          next.settledAt = null;
          next.settledReason = null;
          next.settledWhileWorking = false;
          next.updatedAt = now;
          dirty = true;
          toUnsettleHost.push(tab.id);
        } else if (next.settledWhileWorking && !isActiveSignal) {
          next.settledWhileWorking = false;
          dirty = true;
        }

        if (next.lastStatus !== status) {
          next.lastStatus = status;
          dirty = true;
        }

        if (dirty) {
          pendingUpdates.push({ tabId: tab.id, meta: next });
        }
        workingMeta = next;
      }

      // Evaluate per-machine unload & auto-settle deadlines using post-sync metadata
      const hasLiveTerm = tabPanes.some((p) => p.terminal);
      const isBusy = status === "working" || status === "pending_approval" || status === "awaiting_input";
      if (hasLiveTerm && !isBusy && !workingMeta.unloading && !workingMeta.pendingClosePanes) {
        if (spMs.unloadSettledWhenIdle && workingMeta.settled && workingMeta.settledAt) {
          const dueAt = workingMeta.settledAt + spGraceMs;
          if (now >= dueAt) toUnloadDue.push(tab.id);
          else pushDeadline(dueAt);
        } else if (spMs.unloadSnoozedWhenIdle && workingMeta.snoozedUntil && workingMeta.snoozedAt) {
          const dueAt = workingMeta.snoozedAt + spGraceMs;
          if (now >= dueAt) toUnloadDue.push(tab.id);
          else pushDeadline(dueAt);
        }
      }

      if (
        s.sidebarAutoSettleAfterDays != null &&
        !workingMeta.settled &&
        !workingMeta.snoozedUntil &&
        !workingMeta.archivedAt &&
        workingMeta.pinnedAt == null &&
        !isBusy
      ) {
        const inactiveDays = (now - (workingMeta.lastActivityAt || now)) / 86400000;
        if (inactiveDays >= s.sidebarAutoSettleAfterDays) {
          autoSettleDue.push({ tabId: tab.id, sp, tabPanes });
        }
      }
    }
  }

  const prunedIds = Object.keys(curState.threads).filter((knownId) => !liveTabIds.has(knownId));
  const toastExpired = Boolean(curState.ui.toast && now - curState.ui.toast.createdAt > 5000);
  if (curState.ui.toast && !toastExpired) {
    pushDeadline(curState.ui.toast.createdAt + 5000);
  }

  // Auto-persist active space folders into st.projects so projects survive closing their last terminal,
  // while skipping scratch folders and non-git $HOME folders, backfilling colors, and pruning stale $HOME entries.
  const removedSet = new Set(curState.ui.removedProjectKeys || []);
  const projectsToAdd = {};
  const existingProjects = curState.projects || {};
  const liveProjectKeys = new Set();
  const homeKeysToPrune = [];
  const projectColorUpdates = {};
  const usedProjColors = [];
  for (const [k, p] of Object.entries(existingProjects)) {
    const pm = p?.machine ?? null;
    const pf = normalizeFolderPath(p?.folder || "");
    const pGi = pf ? curState.gitCache?.[locKey(pm, pf)] || curState.gitCache?.[pf] || null : null;
    if (!pf || isScratchFolder(pf, s, pm) || (isHomeFolder(pf) && !pGi?.isGit && !pGi?.commonDir)) {
      homeKeysToPrune.push(k);
    } else if (p.color) {
      usedProjColors.push(p.color);
    }
  }
  const prunedHomeSet = new Set(homeKeysToPrune);
  for (const [k, p] of Object.entries(existingProjects)) {
    if (prunedHomeSet.has(k) || p?.color) continue;
    const picked = pickDistinctProjectColor(usedProjColors, p?.folder || k);
    usedProjColors.push(picked);
    projectColorUpdates[k] = picked;
  }

  const hasCoveringProject = (machine, folderNorm, gitInfo) => {
    const exactKey = projectStorageKey(machine, folderNorm);
    if ((existingProjects[exactKey] && !prunedHomeSet.has(exactKey)) || projectsToAdd[exactKey]) return true;
    const canonNorm = canonicalComparePath(folderNorm, machine);
    const giCommon = gitInfo?.commonDir ? canonicalComparePath(gitInfo.commonDir, machine) : "";
    for (const [k, p] of [...Object.entries(existingProjects), ...Object.entries(projectsToAdd)]) {
      if (prunedHomeSet.has(k)) continue;
      if ((p.machine ?? null) !== (machine ?? null)) continue;
      if (canonicalComparePath(p.folder, machine) === canonNorm) return true;
      if (giCommon) {
        const pGi = curState.gitCache?.[locKey(p.machine ?? null, p.folder)] || curState.gitCache?.[p.folder] || null;
        if (pGi?.commonDir && canonicalComparePath(pGi.commonDir, machine) === giCommon) return true;
      }
    }
    return false;
  };
  for (const sp of allSpaces) {
    if (!sp.folder || isScratchFolder(sp.folder, s, sp.machine ?? null) || sp.name === "No project") continue;
    const pm = sp.machine ?? null;
    const spMs = getMachineSettings(pm, s);
    const normFolder = normalizeFolderPath(sp.folder);
    const gi = curState.gitCache?.[locKey(pm, normFolder)] || curState.gitCache?.[normFolder] || null;
    if (isHomeFolder(normFolder) && !gi?.isGit && !gi?.commonDir) continue;
    const canonFolder = canonicalComparePath(normFolder, pm);
    const pKey = projectStorageKey(pm, canonFolder);
    liveProjectKeys.add(pKey);
    if (removedSet.has(pKey) || removedSet.has(projectStorageKey(pm, normFolder))) continue;
    if (hasCoveringProject(pm, normFolder, gi)) continue;
    if (isManagedWorktreePath(normFolder, spMs, pm) || gi?.isWorktree) continue;
    const nextColor = pickDistinctProjectColor(usedProjColors, canonFolder);
    usedProjColors.push(nextColor);
    projectsToAdd[pKey] = {
      key: pKey,
      name: sp.name || (canonFolder === "/" ? "/" : canonFolder.split("/").filter(Boolean).pop()) || "Project",
      folder: canonFolder,
      machine: pm,
      color: nextColor,
      customColor: false,
      faviconPath: "",
      faviconCheckedAt: 0,
      createdAt: now,
      updatedAt: now,
    };
  }
  const nextRemoved = (curState.ui.removedProjectKeys || []).filter((k) => liveProjectKeys.has(k));
  const removedPruned = nextRemoved.length !== (curState.ui.removedProjectKeys || []).length;
  const projAddKeys = Object.keys(projectsToAdd);
  const colorUpdateKeys = Object.keys(projectColorUpdates);

  let nextState = curState;
  const mutated =
    pendingUpdates.length > 0 ||
    prunedIds.length > 0 ||
    toastExpired ||
    projAddKeys.length > 0 ||
    homeKeysToPrune.length > 0 ||
    colorUpdateKeys.length > 0 ||
    removedPruned;
  if (mutated) {
    nextState = mutateState((draft) => {
      for (const u of pendingUpdates) draft.threads[u.tabId] = u.meta;
      for (const k of prunedIds) delete draft.threads[k];
      for (const k of homeKeysToPrune) delete draft.projects[k];
      for (const k of colorUpdateKeys) {
        if (draft.projects[k]) draft.projects[k].color = projectColorUpdates[k];
      }
      for (const k of projAddKeys) draft.projects[k] = projectsToAdd[k];
      if (removedPruned) draft.ui.removedProjectKeys = nextRemoved;
      if (toastExpired) draft.ui.toast = null;
    });
  }

  // Check if dormant split/resume pane cleanups are ready right now
  let needsAsyncPaneOps = false;
  for (const [tabId, meta] of Object.entries(nextState.threads || {})) {
    const tabPanes = panesByTab.get(tabId) || [];
    if (meta.pendingClosePanes?.length > 0 && tabPanes.some((p) => p.mod === "keep-dormant")) {
      needsAsyncPaneOps = true;
      break;
    }
    if (meta.resuming?.dormantPane && tabPanes.some((p) => p.terminal)) {
      needsAsyncPaneOps = true;
      break;
    }
  }

  for (const tid of toUnsettleHost) {
    run("tab.unsettle", { id: tid });
  }
  for (const wakeId of toWake) {
    run("tab.unsettle", { id: wakeId });
    const wm = nextState.threads[wakeId];
    const wakeMs = getMachineSettings(getTabMachine(wakeId), s);
    if (wm?.unloaded && wakeMs.autoResumeOnUnsettle) resumeThread(wakeId);
  }

  const { workingCount } = syncHostChrome(nextState, activeFocused, allSpaces);

  return {
    mutated,
    nextDeadlineAt,
    finishedWorkingTabs,
    needsAsyncPaneOps,
    toUnloadDue,
    autoSettleDue,
    workingCount,
  };
}

export function syncHostChrome(stArg = null, focusArg = null, spacesArg = null) {
  const nextState = stArg || getState();
  const activeFocused = focusArg || focused();
  const allSpaces = spacesArg || spaces();
  const now = Date.now();
  const dStatus = getDaemonStatus();
  const dPeers = getDaemonPeers();
  const curMeta = activeFocused?.tab ? nextState.threads[activeFocused.tab] : null;
  const activeSpace = activeFocused?.tab
    ? allSpaces.find((sp) => sp.tabs?.some((tb) => tb.id === activeFocused.tab))
    : null;
  const activeMachine = activeSpace?.machine ?? curMeta?.snapshot?.machine ?? null;
  const activePeerDisconnected = Boolean(
    activeMachine &&
      dPeers.some(
        (p) =>
          p?.name === activeMachine &&
          !p?.protocol_mismatch &&
          p?.state !== "not_installed" &&
          p?.error_code !== "not_installed" &&
          (p?.state === "unreachable" || p?.state === "reconnecting" || p?.state === "offline")
      )
  );
  const daemonBannerNeeded =
    dStatus.status === "incompatible" ||
    (dStatus.status === "disconnected" &&
      (dStatus.errorCode === "daemon_offline" || dStatus.errorCode === "connect_failed")) ||
    dPeers.some((p) => p?.protocol_mismatch || p?.state === "not_installed" || p?.error_code === "not_installed") ||
    activePeerDisconnected;
  const bannerNeeded = Boolean(
    daemonBannerNeeded ||
      (curMeta &&
        (curMeta.settled ||
          (curMeta.snoozedUntil && curMeta.snoozedUntil > now && !curMeta.wokeFromSnooze) ||
          curMeta.wokeFromSnooze))
  );
  const lTree = layout();
  const bannerNode = findLayoutNode(lTree?.root || lTree, "banner");
  if (bannerNode) {
    if (bannerNeeded && bannerNode.hidden) run("layout.show", { id: "banner" });
    else if (!bannerNeeded && !bannerNode.hidden) run("layout.hide", { id: "banner" });
  }

  // Memoize host dock badge & window title updates so identical values cause 0 calls
  const workingCount = Object.values(nextState.threads || {}).filter((m) => m?.lastStatus === "working").length;
  const blockedCount = Object.values(nextState.threads || {}).filter(
    (m) => m?.lastStatus === "pending_approval" || m?.lastStatus === "awaiting_input"
  ).length;
  const nextBadge = blockedCount > 0 ? `${blockedCount}` : workingCount > 0 ? `${workingCount}` : null;
  if (nextBadge !== globalThis.__keepLastBadge) {
    globalThis.__keepLastBadge = nextBadge;
    setBadge(nextBadge);
  }

  let nextTitle = "Herdr Keep";
  if (curMeta) {
    const spObj = allSpaces.find((x) => x.id === curMeta.spaceId);
    nextTitle = `${curMeta.title} — ${spObj?.name || "Herdr Keep"}`;
  }
  if (nextTitle !== globalThis.__keepLastWinTitle) {
    globalThis.__keepLastWinTitle = nextTitle;
    setWindowTitle(nextTitle);
  }
  return { workingCount, blockedCount, bannerNeeded };
}

export function findLayoutNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children || []) {
    const hit = findLayoutNode(child, id);
    if (hit) return hit;
  }
  return null;
}

export function isSidebarHidden() {
  const n = findLayoutNode(layout()?.root || layout(), "sidebar");
  return Boolean(n?.hidden);
}

export function getSideAnim() {
  return shared("keep.sideAnim") || "open";
}

export function getPanelAnim() {
  return shared("keep.panelAnim") || "open";
}

export function toggleLeftSidebar(cx = null) {
  const hidden = isSidebarHidden();
  if (hidden) {
    if (cx?.timer?.after && !checking()) {
      setShared("keep.sideAnim", "entering");
      run("layout.show", { id: "sidebar" });
      cx.timer.after(32, () => {
        if (shared("keep.sideAnim") === "entering") setShared("keep.sideAnim", "open");
      });
    } else {
      setShared("keep.sideAnim", "open");
      run("layout.show", { id: "sidebar" });
    }
    return;
  }

  if (cx?.timer?.after && !checking()) {
    setShared("keep.sideAnim", "closing");
    cx.timer.after(150, () => {
      if (shared("keep.sideAnim") === "closing") {
        run("layout.hide", { id: "sidebar" });
        setShared("keep.sideAnim", "open");
      }
    });
  } else {
    setShared("keep.sideAnim", "open");
    run("layout.hide", { id: "sidebar" });
  }
}

export function isPanelOpen(panelId = "panel") {
  const n = findLayoutNode(layout()?.root || layout(), panelId);
  return Boolean(n && !n.hidden);
}

export function openRightPanel(tabName, cx = null) {
  const wasClosed = !isPanelOpen("panel");
  setUi({ rightPanelTab: tabName });
  run("layout.select", { stack: "panel-body", child: tabName });
  if (wasClosed) {
    if (cx?.timer?.after && !checking()) {
      setShared("keep.panelAnim", "entering");
      run("layout.show", { id: "panel" });
      cx.timer.after(32, () => {
        if (shared("keep.panelAnim") === "entering") setShared("keep.panelAnim", "open");
      });
    } else {
      setShared("keep.panelAnim", "open");
      run("layout.show", { id: "panel" });
    }
  } else if (shared("keep.panelAnim") === "closing") {
    setShared("keep.panelAnim", "open");
  }
}

export function closeRightPanel(cx = null) {
  if (!isPanelOpen("panel")) return;
  if (cx?.timer?.after && !checking()) {
    setShared("keep.panelAnim", "closing");
    cx.timer.after(150, () => {
      if (shared("keep.panelAnim") === "closing") {
        run("layout.hide", { id: "panel" });
        setShared("keep.panelAnim", "open");
      }
    });
  } else {
    setShared("keep.panelAnim", "open");
    run("layout.hide", { id: "panel" });
  }
}

export function toggleRightPanel(tabName, cx = null) {
  const lTree = layout();
  const activeTab = findLayoutNode(lTree?.root || lTree, "panel-body")?.active || getState().ui.rightPanelTab;
  const open = isPanelOpen("panel");
  if (open && activeTab === tabName && getPanelAnim() !== "closing") {
    closeRightPanel(cx);
  } else {
    openRightPanel(tabName, cx);
  }
}

export function handleUndoToast() {
  const toast = getState().ui.toast;
  if (!toast?.undoAction) return;
  const act = toast.undoAction;
  clearToast();
  if (act.type === "restore_thread_meta" && act.prev) {
    const machine = getTabMachine(act.tabId);
    mutateState((d) => {
      d.threads[act.tabId] = act.prev;
    });
    if (!act.prev.settled) run("tab.unsettle", { id: act.tabId });
    enqueueDaemonMutation({
      method: "thread.settle",
      params: {
        ...toRpcTargetParams(resolveDaemonTarget(machine)),
        tab_id: wireTabIdForMachine(act.tabId, machine),
        settled: Boolean(act.prev.settled),
        reason: act.prev.settledReason || null,
      },
      threadKey: act.tabId,
      dedupeKey: `settle:${act.tabId}`,
      patch: {
        settled: Boolean(act.prev.settled),
        settledAt: act.prev.settledAt ?? null,
        settledReason: act.prev.settledReason ?? null,
        settledWhileWorking: Boolean(act.prev.settledWhileWorking),
      },
    });
  } else if (act.type === "wake") {
    wakeThread(act.tabId);
  } else if (act.type === "unarchive") {
    unarchiveThread(act.tabId);
  }
}

export async function createNewThread({ projectSpaceId, projectName = null, machine, folder, name, worktreeMode, branchName, agentKind, promptText, isScratch = false }) {
  const matchedById = projectSpaceId ? spaces().find((sp) => sp.id === projectSpaceId) : null;
  const targetMachine = machine !== undefined ? (machine || null) : (matchedById?.machine ?? null);
  let targetFolder = folder ? await expandMachinePath(folder, targetMachine) : (targetMachine ? "" : home());
  let baseProjectFolder = targetFolder;
  let targetSpaceId = projectSpaceId || null;
  let isWorktree = false;
  let argv = null;

  let daemonPrepared = false;
  try {
    const prep = await sendDaemonRpc((c) =>
      c.prepareThread(
        {
          folder: targetFolder,
          worktree_mode: isScratch ? null : worktreeMode,
          branch_name: branchName,
          is_scratch: Boolean(isScratch),
          agent: agentKind,
          name,
          prompt_text: promptText,
        },
        resolveDaemonTarget(targetMachine)
      )
    );
    if (prep?.ok) {
      daemonPrepared = true;
      targetFolder = prep.folder || targetFolder;
      baseProjectFolder = prep.baseProjectFolder ?? "";
      isWorktree = Boolean(prep.isWorktree);
      if (isScratch) targetSpaceId = null;
      if (Array.isArray(prep.argv)) argv = prep.argv;
      if (prep.warning) {
        notify({ title: t("notify.wtFailedTitle"), body: prep.warning, level: "warning" });
      }
    }
  } catch {}

  if (!daemonPrepared) {
    if (isScratch) {
      baseProjectFolder = "";
      targetSpaceId = null;
    }
    if (agentKind === "claude") {
      argv = targetMachine ? ["claude", "--plugin-dir", "~/.config/herdr-app/agent-hooks/claude-plugin"] : ["claude", "--plugin-dir", getClaudePluginDir()];
    } else if (agentKind === "codex") {
      argv = ["codex", "--no-daemon"];
    } else if (agentKind === "agy") {
      argv = ["agy"];
    } else if (agentKind === "omp") {
      argv = ["omp"];
    } else if (agentKind === "omo") {
      argv = ["omo"];
    }
  }

  // Remember last used agent for quick launcher defaults
  if (agentKind) setUi({ lastAgent: agentKind });

  // Persist parent project in st.projects before opening/reusing its space
  const fallbackBaseName = baseProjectFolder ? baseProjectFolder.split("/").filter(Boolean).pop() : targetMachine ? `${targetMachine} ~` : "Project";
  const resolvedProjectName = isScratch
    ? "No project"
    : String(projectName || "").trim() || matchedById?.name || fallbackBaseName || "Project";
  if (!isScratch && baseProjectFolder) {
    registerProject({ name: resolvedProjectName, folder: baseProjectFolder, machine: targetMachine });
  }

  // If project folder changed (e.g. worktree) or no target space exists, open in matching space or create one
  const normTarget = normalizeFolderPath(targetFolder);
  const matchedSpace = isScratch
    ? null
    : targetSpaceId
      ? spaces().find((sp) => sp.id === targetSpaceId && (sp.machine ?? null) === targetMachine)
      : normTarget
        ? spaces().find((sp) => (sp.machine ?? null) === targetMachine && normalizeFolderPath(sp.folder) === normTarget)
        : null;

  if (matchedSpace && !isWorktree) {
    run("tab.new", {
      space: matchedSpace.id,
      name: name || undefined,
      folder: targetFolder || undefined,
      argv: argv || undefined,
      task: promptText || undefined,
      focus: true,
    });
  } else {
    run("space.new", {
      name: isScratch ? "No project" : resolvedProjectName,
      folder: targetFolder || undefined,
      tab: name || undefined,
      argv: argv || undefined,
      task: promptText || undefined,
      machine: targetMachine ?? "",
      focus: true,
    });
  }
}
