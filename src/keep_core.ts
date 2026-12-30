// Canonical Herdr Keep engine shared by all Herdr keep-* mods.
// Authoritative copy: src/keep_core.js (synced into each mods/keep-* folder by scripts/install.py).

import { div, svg, image } from "gpui-kit";
import type { Color, Context, Element, FocusHandle } from "gpui-kit";
import { v_flex, h_flex, Popup } from "gpui-base";
import type { ScrollHandle } from "gpui-base";
import * as fs from "fs/promises";
import { MESSAGES, SUPPORTED_LOCALES, normalizeLocale } from "./keep_i18n.ts";
import {
  KeepClient,
  KeepClientError,
  scheduleSafeTimer,
  hasLiveTimerProvider,
  closeSocketWithTimeout,
  CLIENT_SCHEMA_VERSION,
  CLIENT_RELEASE_VERSION,
} from "./keep_client.ts";
import {
  SESSION_SHELVES,
  ACTIVITY_SEVERITY,
  ATTENTION_PRIORITY,
  ELEVATED_ATTENTION_KINDS,
  ATTENTION_URGENCY_RANKS,
  WORKING_HYSTERESIS_MAX_MS,
  DEFAULT_WORKING_HYSTERESIS_MS,
  RESUME_RESTORE_WOKE_GRACE_MS,
  normalizeRawHostStatus,
  activitySeverity,
  isBusyActivity,
  isElevatedAttentionKind,
} from "./keep_session_semantics.ts";
import {
  AGENT_CATALOG,
  AGENT_IDS,
  AGENT_PICKER_CHOICES,
  AGENT_SETTINGS_ROWS,
  detectAgentKindFromCatalog,
  getAgentLaunchArgs,
  type AgentCatalogEntry,
} from "./keep_agents.ts";
export { AGENT_CATALOG, AGENT_IDS, AGENT_PICKER_CHOICES, AGENT_SETTINGS_ROWS };
export type { AgentCatalogEntry, ResolvedMachineAgent };
import type {
  AgentDef,
  AttentionKind,
  AttentionSource,
  ChildAgentView,
  ChildrenRollup,
  DaemonPeer,
  DaemonStatus,
  DormantSnapshot,
  HandoffPreflightReport,
  HandoffTransferView,
  KeepClientStatusInfo,
  KeepCx,
  KeepRpcEvent,
  KeepSettings,
  KeepState,
  KeepTarget,
  KeepUiState,
  PendingIntent,
  PopupPressState,
  ProjectMeta,
  ResolvedMachineAgent,
  ResolvedSession,
  SessionAttention,
  SessionGuards,
  SessionHandoffSettings,
  SessionResidency,
  SessionShelf,
  SessionSnapshot,
  SessionView,
  SnoozePreset,
  ChildAwaitMode,
  SnoozeWakePolicy,
  ThemePalette,
  TrackedPr,
  WakeOrigin,
  WakeSignalView,
  WorktreeCleanupRule,
} from "./keep_types.ts";
export type { TrackedPr };
import {
  FILE_STAGE_KEY,
  SUBTAB_ORDER_KEY,
  fileTabKey,
  fileExtensionOf,
  basenameOfPath,
  emptyThreadFileStage,
  readFileStageStore,
  getThreadFileStage,
  openFileInStage,
  pinFileTab,
  activateFileTab,
  closeFileTab,
  closeAllFileTabs,
  reorderFileTabs,
  setFileStageMode,
  setFileSplitAxis,
  setFileStageFocus,
  toggleFileSplitCompare,
  setSecondaryFileTab,
  splitFileTab,
  unsplitFileTab,
  setHeaderSubtabsMode,
  getHeaderSubtabsMode,
  SUBTABS_RESOLVED_MODE_KEY,
  HEADER_BOUNDS_KEY,
  readSubtabOrderStore,
  applySubtabOrder,
  reorderSubtabs,
  pruneDeadFileStages,
  fileStageSignature,
} from "./keep_file_stage.ts";
import type {
  OpenFileTab,
  FileStageMode,
  FileSplitAxis,
  FileStageFocus,
  ThreadFileStage,
  FileStageStore,
} from "./keep_file_stage.ts";
import {
  I,
  hostUiFontSize,
  hostCodeFont,
  hostTerminalLook,
  UI,
  getHerdrHostLanguage,
  getLanguageSetting,
  getActiveLocale,
  withActiveLocale,
  withFrameSnapshot,
  getActiveFrameSnapshot,
  frameShared,
  invalidateFrameShared,
  frameHostSettings,
  hostZoom,
  measureHeight,
  measuredHeight,
  t,
  registerTimerDisposeHook,
  registerTimerMountHook,
  makeTimerProviderFromCx,
  setSyncTimerProviderFromCx,
  clearSyncTimerProvider,
  hasActiveModTimerEntries,
  bindModTimerContext,
  OPEN_DIALOGS_KEY,
  FOCUSED_FIELD_KEY,
  createViewScope,
  getQaFrameCollector,
  setQaScopeMeta,
  zedInertRegion,
  zedParentScope,
  zedHoverGroup,
  zedDisclosureBody,
  zedScrollRegion,
  zedScrollThumb,
  zedInteractive,
  zedTab,
  zedTabStrip,
  zedListRow,
  zedDisclosureHeader,
  zedVirtualList,
  zedReorderStrip,
  zedCodeEditor,
  zedMarkdownView,
  zedNotice,
  attentionPill,
  ATTENTION_PILL,
  machineIcon,
  fairTextWidth,
  codeLineH,
  AsyncLoader,
  normalizeKey,
  newTextInput,
  keepKeyboardAfterPress,
  clearFocusedField,
  onInputChange,
  setInputFocusTracked,
  isInputFocused,
  anyInputFocused,
  C,
  mixHex,
  withAlpha,
  flexTruncateText,
  flexRowClipped,
  zedIconBtn,
  zedBtn,
  zedInputField,
  zedInputBar,
  zedRailRow,
  zedPill,
  formatHostLabel,
  formatBindingLabel,
  formatBindingCountLabel,
  renderHostPill,
  localHostTooltip,
  machineTone,
  activityGlyph,
  handoffIssueText,
  ACTION_ICON,
  zedMenuRow,
  activeRowLook,
  zedMenuList,
  zedMenuSep,
  zedVRule,
  zedSearchBar,
  zedSectionHead,
  zedEmpty,
  zedCheckbox,
  zedTile,
  branchMark,
  zedConfirm,
  zedFocusOrder,
  listCursorIndex,
  createPlaceholderSync,
  editorSyntaxColors,
  zedKbd,
  raiseHangul,
  zedDlgHead,
  zedDlgFoot,
  zedFloatCard,
  zedDialogFrame,
  zedPopupFrame,
  bindPopupEscapeKey,
  zedSwitch,
  zedSeg,
  chosenLook,
  zedStepper,
  SIDEBAR_MOTION,
  planSidebarMotion,
  sidebarMoveMarks,
  placeSidebarFlip,
  sidebarSpringOffset,
  fileExtensionColor,
} from "./keep_ui.ts";
import {
  definePrimitive,
  createAction,
  createToggle,
  createSelection,
  createDisclosure,
  createTextField,
  createOverlay,
  createHoverReveal,
  createVirtualList,
  createReorder,
  createContextMenu,
  createInlineEdit,
  createCodeEditor,
  createStepper,
} from "./keep_ui_sdk.ts";
import type { SidebarUserMove, ZedInteractiveSpec } from "./keep_ui.ts";

export {
  FILE_STAGE_KEY,
  SUBTAB_ORDER_KEY,
  fileTabKey,
  fileExtensionOf,
  basenameOfPath,
  emptyThreadFileStage,
  readFileStageStore,
  getThreadFileStage,
  openFileInStage,
  pinFileTab,
  activateFileTab,
  closeFileTab,
  closeAllFileTabs,
  reorderFileTabs,
  setFileStageMode,
  setFileSplitAxis,
  setFileStageFocus,
  toggleFileSplitCompare,
  setSecondaryFileTab,
  splitFileTab,
  unsplitFileTab,
  setHeaderSubtabsMode,
  getHeaderSubtabsMode,
  SUBTABS_RESOLVED_MODE_KEY,
  HEADER_BOUNDS_KEY,
  readSubtabOrderStore,
  applySubtabOrder,
  reorderSubtabs,
  pruneDeadFileStages,
  fileStageSignature,
};
export type { OpenFileTab, FileStageMode, FileSplitAxis, FileStageFocus, ThreadFileStage, FileStageStore };
export {
  CLIENT_SCHEMA_VERSION,
  CLIENT_RELEASE_VERSION,
  SESSION_SHELVES,
  ACTIVITY_SEVERITY,
  ATTENTION_PRIORITY,
  ELEVATED_ATTENTION_KINDS,
  ATTENTION_URGENCY_RANKS,
  WORKING_HYSTERESIS_MAX_MS,
  DEFAULT_WORKING_HYSTERESIS_MS,
  RESUME_RESTORE_WOKE_GRACE_MS,
  normalizeRawHostStatus,
  activitySeverity,
  isElevatedAttentionKind,
  I,
  hostUiFontSize,
  hostCodeFont,
  hostTerminalLook,
  UI,
  getHerdrHostLanguage,
  getLanguageSetting,
  getActiveLocale,
  withActiveLocale,
  withFrameSnapshot,
  getActiveFrameSnapshot,
  frameShared,
  frameHostSettings,
  hostZoom,
  measureHeight,
  measuredHeight,
  t,
  bindModTimerContext,
  setSyncTimerProviderFromCx,
  scheduleSafeTimer,
  hasLiveTimerProvider,
  closeSocketWithTimeout,
  createViewScope,
  getQaFrameCollector,
  setQaScopeMeta,
  zedInertRegion,
  zedParentScope,
  zedHoverGroup,
  zedDisclosureBody,
  zedScrollRegion,
  zedScrollThumb,
  zedInteractive,
  zedTab,
  zedTabStrip,
  zedListRow,
  zedDisclosureHeader,
  zedVirtualList,
  zedReorderStrip,
  zedCodeEditor,
  zedMarkdownView,
  zedNotice,
  attentionPill,
  ATTENTION_PILL,
  machineIcon,
  fairTextWidth,
  codeLineH,
  definePrimitive,
  createAction,
  createToggle,
  createSelection,
  createDisclosure,
  createTextField,
  createOverlay,
  createHoverReveal,
  createVirtualList,
  createReorder,
  createContextMenu,
  createInlineEdit,
  createCodeEditor,
  createStepper,
  AsyncLoader,
  normalizeKey,
  keepKeyboardAfterPress,
  clearFocusedField,
  newTextInput,
  onInputChange,
  setInputFocusTracked,
  isInputFocused,
  anyInputFocused,
  C,
  mixHex,
  withAlpha,
  flexTruncateText,
  flexRowClipped,
  zedIconBtn,
  zedBtn,
  zedInputField,
  zedInputBar,
  zedRailRow,
  zedPill,
  formatHostLabel,
  formatBindingLabel,
  formatBindingCountLabel,
  renderHostPill,
  localHostTooltip,
  machineTone,
  activityGlyph,
  handoffIssueText,
  ACTION_ICON,
  zedMenuRow,
  activeRowLook,
  zedMenuList,
  zedMenuSep,
  zedVRule,
  zedSearchBar,
  zedSectionHead,
  zedEmpty,
  zedCheckbox,
  zedTile,
  branchMark,
  zedConfirm,
  zedFocusOrder,
  listCursorIndex,
  createPlaceholderSync,
  editorSyntaxColors,
  zedKbd,
  raiseHangul,
  zedDlgHead,
  zedDlgFoot,
  zedFloatCard,
  zedDialogFrame,
  zedPopupFrame,
  bindPopupEscapeKey,
  zedSwitch,
  zedSeg,
  chosenLook,
  zedStepper,
  SIDEBAR_MOTION,
  planSidebarMotion,
  sidebarMoveMarks,
  placeSidebarFlip,
  sidebarSpringOffset,
  fileExtensionColor,
};
export type { ZedInteractiveSpec };

import {
  spaces as _rawSpaces,
  panes as _rawPanes,
  agents as _rawAgents,
  terminals as _rawTerminals,
  focused as _rawFocused,
  props as hostProps,
  machines as _rawMachines,
  layout as _rawLayout,
  window as _rawHostWindow,
  keys as _rawHostKeys,
  knownAgents,
  run as _rawRun,
  openOverlay,
  closeOverlay,
  notify,
  exec,
  hc,
  readTextFile,
  writeTextFile,
  home as _rawHome,
  appHome as _rawAppHome,
  setShared as _rawSetShared,
  setWindowTitle,
  setBadge,
  checking,
} from "herdr";
import type { SpaceInfo } from "herdr";
import * as _herdrNs from "herdr";

function frameRaw<T>(slot: string, fn: () => T): T {
  const snap = getActiveFrameSnapshot();
  if (!snap) return fn();
  if (slot in snap.raw) return snap.raw[slot] as T;
  const val = fn();
  snap.raw[slot] = val;
  return val;
}

export const frameSpaces = () => frameRaw("spaces", _rawSpaces);
export const framePanes = () => frameRaw("panes", _rawPanes);
export const frameTerminals = () => frameRaw("terminals", _rawTerminals);
export const frameAgents = () => frameRaw("agents", _rawAgents);
export const frameMachines = () => frameRaw("machines", _rawMachines);
export const frameFocused = () => frameRaw("focused", _rawFocused);
export const frameLayout = () => frameRaw("layout", _rawLayout);
const spaces = frameSpaces;
const panes = framePanes;
const terminals = frameTerminals;
const agents = frameAgents;
const machines = frameMachines;
const focused = frameFocused;
const layout = frameLayout;
const hostSettings = () => frameHostSettings();
const hostWindow = () => frameRaw("window", _rawHostWindow);
const hostKeys = () => frameRaw("keys", () => (typeof _rawHostKeys === "function" ? _rawHostKeys() || [] : []));
export const frameHome = () => frameRaw("home", _rawHome);
const home = frameHome;
const appHome = () => frameRaw("appHome", _rawAppHome);
const shared = (key: string): any => frameShared(key);
function setShared(key: string, value: unknown): any {
  const res = _rawSetShared(key, value);
  invalidateFrameShared(key, value, true);
  return res;
}

/**
 * Every shared value settings resolution reads. Resolution runs once per change of these inputs
 * (compared by value), not once per call: renders read the memoized result.
 */
const SETTINGS_INPUT_KEYS = [
  "keep.settings",
  "keep.fleetSettings",
  "keep.localSettingsOverrides",
  "keep.remoteMachineEffective",
  "keep.remoteV2Peers",
  "keep.rpcOutbox",
] as const;

interface ResolvedSettingsMemo {
  inputs: string;
  local: ResolvedKeepSettings;
  machines: Map<string, ResolvedKeepSettings>;
}

let _resolvedSettingsMemo: ResolvedSettingsMemo | null = null;

function resolvedSettingsMemo(): ResolvedSettingsMemo {
  const snap = getActiveFrameSnapshot();
  const pinned = snap?.core.resolvedSettings as ResolvedSettingsMemo | undefined;
  if (pinned) return pinned;
  const inputs = JSON.stringify(SETTINGS_INPUT_KEYS.map((k) => shared(k) ?? null));
  if (_resolvedSettingsMemo?.inputs !== inputs) {
    _resolvedSettingsMemo = {
      inputs,
      local: brandResolvedSettings(computeLocalSettings(), "local"),
      machines: new Map(),
    };
  }
  if (snap) snap.core.resolvedSettings = _resolvedSettingsMemo;
  return _resolvedSettingsMemo;
}

/** Brands objects that are already fully resolved for one machine key. */
const _resolvedSettingsMachine = new WeakMap<object, string>();

function brandResolvedSettings<T extends object>(settings: T, machineKey: string): T {
  _resolvedSettingsMachine.set(settings, machineKey);
  return settings;
}

function isResolvedSettingsFor(settings: unknown, machine: string | null | undefined): boolean {
  return (
    !!settings &&
    typeof settings === "object" &&
    _resolvedSettingsMachine.get(settings as object) === normalizeMachineKey(machine)
  );
}

function run(cmd: string, args?: any): any {
  const snap = getActiveFrameSnapshot();
  if (snap && typeof cmd === "string" && cmd.startsWith("layout.")) {
    delete snap.raw.layout;
  }
  return _rawRun(cmd, args);
}

export function getClaudePluginDir(): string {
  return `${appHome().replace(/[\\/]+$/, "")}/agent-hooks/claude-plugin`;
}

export function isMacPlatform(): boolean {
  return (hostWindow()?.platform || "macos") === "macos";
}

/**
 * Whether the platform presents the Herdr window (`window().visible`, herdr-app 0.1.18+).
 * Only an explicit `false` means hidden: no window (`herdr-app check`) or a host without the
 * field keeps work running. Mods that read `window()` re-render when it changes, so a timer
 * that pauses on `false` resumes from `render` once the window shows again.
 */
export function isWindowVisible(): boolean {
  return hostWindow()?.visible !== false;
}

export function titlebarLeftPadding(): number {
  const w = hostWindow() as Record<string, any> | null;
  const root = layout() as Record<string, any> | null;
  const lights = root?.traffic_lights || root?.root?.traffic_lights;
  if (w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && Array.isArray(lights)) {
    // Round up: the padding is a lower bound that must clear the buttons once zoomed back.
    return Math.ceil((lights[0] + 64) / hostZoom());
  }
  // The first button is flush with the window's edge.
  return 0;
}

export function formatStroke(stroke: unknown, mac = isMacPlatform()): string {
  const s = String(stroke || "").trim();
  if (!s) return "";
  const names: Record<string, string> = mac
    ? { ctrl: "⌃", alt: "⌥", shift: "⇧", cmd: "⌘", fn: "fn" }
    : { ctrl: "Ctrl", alt: "Alt", shift: "Shift", cmd: "Super", fn: "Fn" };
  const alias: Record<string, string> = { secondary: mac ? "cmd" : "ctrl", super: "cmd", win: "cmd" };
  return s
    .split(/\s+/)
    .map((part) => {
      const tokens = part.split("-");
      let key = tokens.pop() || "";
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
      return [
        ...Object.keys(names)
          .filter((m) => held.has(m))
          .map((m) => names[m]),
        label,
      ].join(mac ? "" : "+");
    })
    .join(" ");
}

export function formatShortcut(action: string, fallback = ""): string {
  const mac = isMacPlatform();
  const list = typeof hostKeys === "function" ? hostKeys() || [] : [];
  const binding =
    list.find((b) => b.section === "layout:keep" && b.action === action) ||
    list.find((b) => b.section === "global" && b.action === action);
  const stroke = binding?.keys?.trim() || fallback;
  return stroke ? formatStroke(stroke, mac) : "";
}

let _cachedShortcutMac: boolean | null = null;
let _cachedShortcutSig = "";
let _cachedShortcutMap: Map<string, string> | null = null;

export function buildShortcutMap(): (action: string, fallback?: string) => string {
  const snap = getActiveFrameSnapshot();
  if (snap && snap.core.shortcut) return snap.core.shortcut;
  const mac = isMacPlatform();
  const list = typeof hostKeys === "function" ? hostKeys() || [] : [];
  let sig = `${list.length}`;
  for (let i = 0; i < list.length; i++) {
    const b = list[i];
    if (!b?.action || !b?.keys) continue;
    if (b.section === "layout:keep" || b.section === "global") {
      sig += `|${b.section}:${b.action}=${b.keys}`;
    }
  }
  let byAction = _cachedShortcutMap;
  if (!byAction || _cachedShortcutMac !== mac || _cachedShortcutSig !== sig) {
    byAction = new Map<string, string>();
    // An action with several keys shows the one with the fewest modifiers.
    const layoutTokens = new Map<string, number>();
    for (const b of list) {
      if (!b?.action || !b?.keys) continue;
      if (b.section === "layout:keep") {
        const tokens = b.keys.split("-").length;
        if (tokens > (layoutTokens.get(b.action) ?? Infinity)) continue;
        layoutTokens.set(b.action, tokens);
        byAction.set(b.action, formatStroke(b.keys, mac));
      } else if (b.section === "global" && !byAction.has(b.action)) {
        byAction.set(b.action, formatStroke(b.keys, mac));
      }
    }
    _cachedShortcutMac = mac;
    _cachedShortcutSig = sig;
    _cachedShortcutMap = byAction;
  }
  const mapRef = byAction;
  const fn = (action: string, fallback = "") => mapRef.get(action) || (fallback ? formatStroke(fallback, mac) : "");
  if (snap) snap.core.shortcut = fn;
  return fn;
}

export function primaryEnterHint(): string {
  return isMacPlatform() ? "⌘↵" : "Ctrl+↵";
}

/**
 * Where to open a popup `popupW` wide under the trigger `bounds`. The host scales the popup's
 * `width` by the zoom but places `at` as given, and `bounds` are window pixels, so the anchor is
 * computed in window pixels with the popup's width and the gap under the trigger scaled to match.
 * The 8px edge margin mirrors the host's own clamp, which is in window pixels.
 */
export function popupAnchor(
  bounds: { x?: number; y?: number; width?: number; height?: number } | null | undefined,
  popupW = 260,
  align = "left"
): { x: number; y: number } | undefined {
  if (!bounds || typeof bounds.x !== "number" || typeof bounds.y !== "number") return undefined;
  const z = hostZoom();
  const x =
    align === "right"
      ? Math.max(8, Math.round(bounds.x + (bounds.width || 0) - popupW * z))
      : Math.max(8, Math.round(bounds.x));
  const y = Math.max(8, Math.round(bounds.y + (bounds.height || 0) + 4 * z));
  return { x, y };
}

export function openExternalUrl(url: string, cx: KeepCx | Record<string, any> | null = null): void {
  const u = String(url || "").trim();
  const hasControlChar = Array.from(u).some((ch) => {
    const cc = ch.charCodeAt(0);
    return cc < 0x20 || cc === 0x7f;
  });
  if (!u || !/^https?:\/\/\S+$/i.test(u) || hasControlChar) return;
  const cxAny = cx as Record<string, any> | null;
  if (typeof cxAny?.open_url === "function") {
    cxAny.open_url(u);
    return;
  }
  const plat = hostWindow()?.platform || "macos";
  if (plat === "macos") exec("open", [u]).catch(() => {});
  else if (plat === "windows") {
    if (/[&|<>^%"!\r\n]/.test(u)) return;
    exec("cmd", ["/c", "start", "", u]).catch(() => {});
  } else exec("xdg-open", [u]).catch(() => {});
}

function encodeUtf8BytesFallback(str: string): Uint8Array {
  const bytes: number[] = [];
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

function utf8ToBase64(str: string): string {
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

export function copyToClipboard(text: string, cx: KeepCx | Record<string, any> | null = null): void {
  const val = String(text ?? "");
  const cxAny = cx as Record<string, any> | null;
  if (typeof cxAny?.write_to_clipboard === "function") {
    cxAny.write_to_clipboard(val);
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
    exec("sh", [
      "-c",
      'if command -v wl-copy >/dev/null 2>&1; then printf %s "$1" | wl-copy; elif command -v xclip >/dev/null 2>&1; then printf %s "$1" | xclip -selection clipboard; elif command -v xsel >/dev/null 2>&1; then printf %s "$1" | xsel --clipboard --input; fi',
      "sh",
      val,
    ]).catch(() => {});
  }
}

export type { AgentDef };

export const AGENT_DEFS: Record<string, AgentDef> = Object.fromEntries(
  AGENT_CATALOG.map((entry) => [
    entry.id,
    {
      id: entry.id,
      name: entry.name,
      icon: I(entry.icon),
      tint: entry.tint,
      color: entry.color as Color | null,
    },
  ])
);

// =========================================================================
// Regular Dialog vs Alert Dialog Openers & Anchored Popup Toggle Machine
// =========================================================================

export function isNewThreadDraftOpen(): boolean {
  return false;
}

export function closeNewThreadDraft(overlayId: string | null = null): void {
  safeCloseOverlay(overlayId);
}

export function openNewThreadDialog(props: Record<string, any> = {}): string {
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

export function openNewProjectDialog(props: Record<string, any> = {}): string {
  return openOverlay({
    mod: "keep-new-project",
    kind: "dialog",
    frame: "none",
    width: 1,
    height: 1,
    props,
  });
}

export function openSettingsDialog(props: Record<string, any> = {}): string {
  return openOverlay({
    mod: "keep-settings",
    kind: "dialog",
    frame: "none",
    width: 1,
    height: 1,
    props,
  });
}

export function openPrsDialog(props: Record<string, any> = {}): string {
  return openOverlay({
    mod: "keep-prs",
    kind: "dialog",
    frame: "none",
    width: 1,
    height: 1,
    props,
  });
}

/** Opens the archive, filtered by `props.query` when given. */
export function openArchiveDialog(props: Record<string, any> = {}): string {
  return openOverlay({
    mod: "keep-archive",
    kind: "dialog",
    frame: "none",
    width: 1,
    height: 1,
    props,
  });
}

/** The machine switcher in the status bar; its press and its popup must agree on this id to toggle. */
export const HANDOFF_TRIGGER_ID = "hdr-handoff-btn";

export function openHandoffPopup(
  pressState: { bounds?: any; suppressOpen?: boolean } | null | undefined,
  props: Record<string, any> = {},
  { fromShortcut = false }: { fromShortcut?: boolean } = {}
): boolean {
  return toggleAnchoredPopup({
    triggerId: HANDOFF_TRIGGER_ID,
    pressState,
    fromShortcut,
    mod: "keep-handoff",
    width: 320,
    side: "above",
    props,
  });
}

/**
 * The props an overlay's view was opened with, kept in `view._props`. `init` passes its argument.
 * The host's `props()` answers for the copy it is calling: in a task, a timer or after an `await`
 * that can be another mod, so it is read only in `init` and `render`.
 */
export function overlayProps(
  view: { _props?: Record<string, any> },
  initial?: Record<string, any> | null
): Record<string, any> {
  if (!view._props || initial || getActiveFrameSnapshot()) {
    const live = hostProps();
    if (live && typeof live === "object") {
      view._props = initial?.overlay && !live.overlay ? { ...live, overlay: initial.overlay } : live;
    } else if (initial) view._props = { ...initial };
  }
  return view._props || {};
}

export function openConfirmDialog(props: Record<string, any> = {}): string {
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

export function captureAnchorBounds(ev: any): { x: number; y: number; width: number; height: number } | null {
  return ev?.bounds || (ev?.position ? { x: ev.position.x, y: ev.position.y, width: 0, height: 0 } : null);
}

export function markPopupOpened(triggerId: string | null | undefined, overlayId: string | null = null): void {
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

export function markKeepDocWrite({
  machine = null,
  version = null,
}: {
  machine?: string | null;
  version?: number | string | null;
} = {}): void {
  try {
    const now = Date.now();
    const cur = shared("keep.lastDocWrite") as { at?: number; machine?: string | null } | null | undefined;
    if (cur?.at && (cur.machine ?? null) === (machine ?? null) && now - Number(cur.at) < 2000) {
      return;
    }
    setShared("keep.lastDocWrite", { at: now, machine, version });
  } catch {}
}

export function isRecentKeepDocWrite(windowMs = 4500): boolean {
  try {
    const rec = shared("keep.lastDocWrite") as Record<string, any> | null;
    return Boolean(rec?.at && Date.now() - Number(rec.at) <= windowMs);
  } catch {
    return false;
  }
}

export function markPopupClosed(
  triggerId: string | null | undefined,
  overlayId: string | null = null,
  reason = "dismiss"
): void {
  const cur = shared("keep.activePopup") as Record<string, any> | null;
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

export function safeCloseOverlay(id: unknown): boolean {
  if (typeof id === "string" && id.length > 0) {
    closeOverlay(id);
    return true;
  }
  return false;
}

export function closePopupAction(popupProps: Record<string, any> | null | undefined, reason = "action"): void {
  markPopupClosed(popupProps?.triggerId, popupProps?.overlay, reason);
  safeCloseOverlay(popupProps?.overlay);
  if (
    reason === "escape" &&
    !isSidebarHidden() &&
    !String(popupProps?.triggerId || "").startsWith("hdr-") &&
    String(getUi()?.searchQuery || "").trim().length > 0
  ) {
    try {
      run("keep-sidebar.focus_search");
    } catch {}
  }
}

export function closeActivePopup(reason = "toggle"): boolean {
  const cur = shared("keep.activePopup") as Record<string, any> | null;
  if (!cur?.open) return false;
  markPopupClosed(cur.triggerId, cur.overlayId, reason);
  safeCloseOverlay(cur.overlayId);
  return true;
}

export function capturePopupTriggerPress(triggerId: string, ev: any): { bounds: any; suppressOpen: boolean } {
  const bounds = captureAnchorBounds(ev);
  const cur = shared("keep.activePopup") as Record<string, any> | null;
  const now = Date.now();
  if (cur?.open && cur.triggerId === triggerId) {
    closeActivePopup("toggle");
    return { bounds, suppressOpen: true };
  }
  if (
    cur &&
    !cur.open &&
    cur.triggerId === triggerId &&
    cur.reason === "dismiss" &&
    now - (cur.closedAt || 0) < POPUP_DISMISS_GUARD_MS
  ) {
    setShared("keep.activePopup", { ...cur, reason: "toggle" });
    return { bounds, suppressOpen: true };
  }
  return { bounds, suppressOpen: false };
}

export function toggleAnchoredPopup({
  triggerId,
  pressState = null,
  fromShortcut = false,
  mod,
  width = 280,
  align = "left",
  side = "below",
  props = {},
}: {
  triggerId: string;
  pressState?: { bounds?: any; suppressOpen?: boolean } | null;
  /** Opened by a key binding: there is no trigger press, and the pointer may be anywhere. */
  fromShortcut?: boolean;
  mod: string;
  width?: number;
  align?: string;
  /**
   * "above" is for triggers at the window's bottom edge. The host only takes a popup's top left, so
   * the popup spans the whole column over the trigger and the mod draws its card at the bottom of
   * it. The mod sets that height itself, from `props().columnH`: the host gives it no definite one.
   */
  side?: "below" | "above";
  props?: Record<string, any>;
}): boolean {
  const cur = shared("keep.activePopup") as Record<string, any> | null;
  const now = Date.now();
  if (pressState?.suppressOpen) {
    return false;
  }
  if (cur?.open && cur.triggerId === triggerId) {
    closeActivePopup("toggle");
    return false;
  }
  if (
    cur &&
    !cur.open &&
    cur.triggerId === triggerId &&
    cur.reason === "dismiss" &&
    now - (cur.closedAt || 0) < POPUP_DISMISS_GUARD_MS
  ) {
    setShared("keep.activePopup", { ...cur, reason: "toggle" });
    return false;
  }
  if (cur?.open && cur.triggerId !== triggerId) {
    closeActivePopup("switch");
  }
  // A popup opened by a shortcut has no trigger press to hang from, and the host would otherwise
  // open it wherever the pointer happens to be. Use the host's drop-down placement instead
  // (centered, under the header bar), as its own keyboard-opened palette and picker do. Any other
  // open without bounds came from a click, so the pointer is where the user is looking.
  const at = popupAnchor(pressState?.bounds, width, align);
  const z = hostZoom();
  const columnH = at && side === "above" ? Math.max(0, Math.floor((pressState!.bounds.y - 4 * z - 8) / z)) : 0;
  const overlayId = openOverlay({
    mod,
    kind: "popup",
    frame: "none",
    width,
    ...(at && columnH
      ? { at: { x: at.x, y: 8 }, height: columnH }
      : at
        ? { at }
        : fromShortcut
          ? { at: "top", offset: UI.barH + 4 }
          : {}),
    props: { ...props, triggerId, ...(columnH ? { columnH } : {}) },
  });
  markPopupOpened(triggerId, overlayId);
  return true;
}

export function detectAgentKind(raw: unknown): string | null {
  return detectAgentKindFromCatalog(raw);
}

export function agentMeta(kind: string | null | undefined, cArg: ThemePalette | null = null): AgentDef {
  const c = cArg || C();
  return (
    (kind ? AGENT_DEFS[kind] : null) || {
      id: kind || "shell",
      name: kind || "Terminal",
      icon: I("terminal"),
      tint: true,
      color: c.muted,
    }
  );
}

/**
 * Render an agent's icon consistently across header, sidebar, settings, dormant, and dialogs.
 * Uses theme-aware `svg()` when `agent.tint` is true, or `image()` for full-color PNG artwork.
 */
export function renderAgentIcon(
  agent: Partial<AgentDef> | null | undefined,
  size = 16,
  {
    c = null,
    colorOverride = null,
    opacity = 1,
  }: { c?: ThemePalette | null; colorOverride?: Color | null; opacity?: number } = {}
): Element {
  const a: Partial<AgentDef> = agent || { icon: I("terminal"), tint: true, color: "#a1a1aa" };
  const pal = c || C();
  const iconPath = a.icon || I("terminal");
  let el: Element;
  if (a.tint && a.tile) {
    // The glyph fills the plate inside one equal inset, so it stays centered after GPUI rounds
    // the plate and the inset to device pixels; a separately sized glyph splits an odd remainder.
    const inset = Math.max(0, (size - Math.max(10, Math.round(size - 2))) / 2);
    el = div()
      .w(size)
      .h(size)
      .flex_none()
      .p(inset)
      .rounded(Math.max(3, Math.round(size * 0.25)))
      .bg(a.tile)
      .child(
        svg(iconPath)
          .size_full()
          .text_color(colorOverride || a.color || pal.fg)
      );
  } else if (a.tint) {
    el = svg(iconPath)
      .w(size)
      .h(size)
      .flex_none()
      .text_color(colorOverride || a.color || pal.fg);
  } else {
    el = image(iconPath).w(size).h(size).flex_none();
  }
  return opacity < 1 ? el.opacity(opacity) : el;
}

export const MAX_PINNED_AGENTS = 5;

function cleanStringIdList(rawList: unknown, maxLen?: number): string[] {
  if (!Array.isArray(rawList)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    const clean = typeof item === "string" ? item.trim() : "";
    if (!clean || clean === "shell" || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (typeof maxLen === "number" && out.length >= maxLen) break;
  }
  return out;
}

function cloneStringArrayMap(rawMap: unknown, maxLen?: number): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return out;
  for (const [k, v] of Object.entries(rawMap as Record<string, unknown>)) {
    const mk = normalizeMachineKey(k);
    const cleaned = cleanStringIdList(v, maxLen);
    if (cleaned.length > 0) out[mk] = cleaned;
  }
  return out;
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, idx) => v === b[idx]);
}

function readMachineAgentsCache(): Record<string, ResolvedMachineAgent[]> {
  const raw = shared("keep.machineAgentsCache");
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, ResolvedMachineAgent[]>) : {};
}

function writeMachineAgentsCache(machine: string | null | undefined, entries: ResolvedMachineAgent[]): void {
  const mk = normalizeMachineKey(machine);
  const cur = readMachineAgentsCache();
  setShared("keep.machineAgentsCache", { ...cur, [mk]: entries });
}

export function getCachedMachineAgents(machine: string | null | undefined): ResolvedMachineAgent[] | null {
  const mk = normalizeMachineKey(machine);
  const list = readMachineAgentsCache()[mk];
  return Array.isArray(list) ? list : null;
}

const CATALOG_EXACT_ALIAS_MAP: Map<string, string> = (() => {
  const m = new Map<string, string>();
  for (const entry of AGENT_CATALOG) {
    const aliases = [
      entry.id,
      entry.name,
      entry.bin,
      ...(entry.extraBins || []),
      entry.launchArgs[0],
      ...entry.detect.substrings,
      ...entry.detect.commands,
    ];
    for (const raw of aliases) {
      const k = String(raw || "")
        .trim()
        .toLowerCase();
      if (k && !m.has(k)) m.set(k, entry.id);
    }
  }
  return m;
})();

function matchExactCatalogToken(raw: unknown): string | null {
  const s = String(raw || "")
    .trim()
    .toLowerCase();
  if (!s) return null;
  const direct = CATALOG_EXACT_ALIAS_MAP.get(s);
  if (direct) return direct;
  const leaf = (s.split(/[\\/]/).pop() || "").replace(/\.(exe|cmd|bat|ps1)$/i, "");
  return leaf ? CATALOG_EXACT_ALIAS_MAP.get(leaf) || null : null;
}

function matchKnownAgentToCatalog(rawKnown: any): string | null {
  const idHit = matchExactCatalogToken(rawKnown?.id);
  if (idHit) return idHit;
  const rawName = String(rawKnown?.name || "").trim();
  if (rawName) {
    return matchExactCatalogToken(rawName);
  }
  if (Array.isArray(rawKnown?.run) && rawKnown.run.length > 0) {
    const runHit = matchExactCatalogToken(rawKnown.run[0]);
    if (runHit) return runHit;
  }
  if (Array.isArray(rawKnown?.match)) {
    for (const m of rawKnown.match) {
      const hit = matchExactCatalogToken(m);
      if (hit) return hit;
    }
  }
  return null;
}

function applyPinState(
  entries: Array<Omit<ResolvedMachineAgent, "pinned" | "pinIndex">>,
  pinnedIds: readonly string[]
): ResolvedMachineAgent[] {
  const pinOrder = new Map<string, number>();
  pinnedIds.forEach((id, idx) => {
    if (!pinOrder.has(id)) pinOrder.set(id, idx);
  });
  return entries.map((e) => {
    const idx = e.installed ? (pinOrder.get(e.id) ?? -1) : -1;
    return {
      ...e,
      pinned: idx >= 0,
      pinIndex: idx,
    };
  });
}

export function reconcileMachineAgentPins(
  machine: string | null | undefined,
  entries: Array<Omit<ResolvedMachineAgent, "pinned" | "pinIndex">>,
  opts?: { pruneMissing?: boolean }
): ResolvedMachineAgent[] {
  const mk = normalizeMachineKey(machine);
  const s = getSettings();
  const prevPinned = cleanStringIdList(s.pinnedAgentsByMachine?.[mk], MAX_PINNED_AGENTS);
  const prevSeen = cleanStringIdList(s.seenInstalledAgentsByMachine?.[mk]);

  const installedIds = entries.filter((e) => e.installed).map((e) => e.id);
  const installedSet = new Set(installedIds);

  // Drop agents that are no longer installed unless pruneMissing is false (partial/failed probe protection).
  const pruneMissing = opts?.pruneMissing !== false;
  const nextPinned = pruneMissing ? prevPinned.filter((id) => installedSet.has(id)) : [...prevPinned];
  const nextSeen = pruneMissing ? prevSeen.filter((id) => installedSet.has(id)) : [...prevSeen];
  const seenSet = new Set(nextSeen);

  for (const id of installedIds) {
    if (!seenSet.has(id)) {
      seenSet.add(id);
      nextSeen.push(id);
      if (nextPinned.length < MAX_PINNED_AGENTS && !nextPinned.includes(id)) {
        nextPinned.push(id);
      }
    }
  }

  const patch: Partial<KeepSettings> = {};
  if (!stringArraysEqual(prevPinned, nextPinned)) {
    const map = cloneStringArrayMap(s.pinnedAgentsByMachine, MAX_PINNED_AGENTS);
    if (nextPinned.length > 0) map[mk] = nextPinned;
    else delete map[mk];
    patch.pinnedAgentsByMachine = map;
  }
  if (!stringArraysEqual(prevSeen, nextSeen)) {
    const map = cloneStringArrayMap(s.seenInstalledAgentsByMachine);
    if (nextSeen.length > 0) map[mk] = nextSeen;
    else delete map[mk];
    patch.seenInstalledAgentsByMachine = map;
  }
  if (Object.keys(patch).length > 0) {
    updateSettings(patch);
  }

  const resolved = applyPinState(entries, nextPinned);
  writeMachineAgentsCache(machine, resolved);
  return resolved;
}

/** Marks the cached agents of every machine by the pins in force, after pins changed elsewhere. */
export function syncCachedAgentPins(): void {
  const pins = getSettings().pinnedAgentsByMachine;
  for (const [mk, entries] of Object.entries(readMachineAgentsCache())) {
    if (!Array.isArray(entries)) continue;
    writeMachineAgentsCache(mk, applyPinState(entries, cleanStringIdList(pins?.[mk], MAX_PINNED_AGENTS)));
  }
}

export function resolveMachineAgentCatalog(
  machine: string | null | undefined,
  knownAgentsList: Array<Record<string, any>> = [],
  probeAgentIds: readonly string[] = [],
  opts?: { reconcile?: boolean | "additive"; agentBins?: Record<string, string> | null }
): ResolvedMachineAgent[] {
  const probeSet = new Set<string>();
  for (const rawId of probeAgentIds || []) {
    const clean = String(rawId || "")
      .trim()
      .toLowerCase();
    if (clean && clean !== "shell") probeSet.add(clean);
  }

  const knownInstalled = new Map<string, boolean>();
  const customKnown = new Map<string, Omit<ResolvedMachineAgent, "pinned" | "pinIndex">>();
  for (const ka of knownAgentsList || []) {
    if (!ka || typeof ka !== "object") continue;
    const matched = matchKnownAgentToCatalog(ka);
    const installed = Boolean(ka.installed);
    if (matched) {
      knownInstalled.set(matched, Boolean(knownInstalled.get(matched) || installed));
      continue;
    }
    const rawName = String(ka.name || "").trim();
    const rawCmd = Array.isArray(ka.run) && ka.run.length > 0 ? String(ka.run[0] || "").trim() : "";
    const baseKey = (rawName || rawCmd)
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "");
    if (!baseKey || baseKey === "shell" || AGENT_DEFS[baseKey]) continue;
    const runArgv = Array.isArray(ka.run)
      ? ka.run.map((x: unknown) => String(x || "")).filter(Boolean)
      : rawCmd
        ? [rawCmd]
        : null;
    const rawIcon = typeof ka.icon === "string" && ka.icon.trim().endsWith(".svg") ? ka.icon.trim() : I("terminal");
    const prev = customKnown.get(baseKey);
    customKnown.set(baseKey, {
      id: baseKey,
      name: rawName || rawCmd || baseKey,
      icon: rawIcon,
      tint: ka.tint !== false,
      color: typeof ka.color === "string" && ka.color.startsWith("#") ? (ka.color as Color) : null,
      installed: Boolean(prev?.installed || installed),
      run: runArgv || prev?.run || null,
    });
  }

  const additive = opts?.reconcile === "additive";
  const cachedEntries = additive ? getCachedMachineAgents(machine) || [] : [];
  const cachedById = new Map<string, ResolvedMachineAgent>();
  for (const prev of cachedEntries) {
    if (prev?.id) cachedById.set(prev.id, prev);
  }

  const probeBins = opts?.agentBins && typeof opts.agentBins === "object" ? opts.agentBins : null;
  const entries: Array<Omit<ResolvedMachineAgent, "pinned" | "pinIndex">> = AGENT_CATALOG.map((entry) => {
    const def = AGENT_DEFS[entry.id];
    const cached = cachedById.get(entry.id);
    const cachedInstalled = additive && Boolean(cached?.installed);
    const resolvedBin =
      typeof probeBins?.[entry.id] === "string" && probeBins[entry.id].trim() ? probeBins[entry.id].trim() : null;
    const launchRun =
      resolvedBin && entry.launchArgs.length > 0
        ? [resolvedBin, ...entry.launchArgs.slice(1)]
        : additive && cached?.run && cached.run.length > 0
          ? cached.run
          : null;
    return {
      id: entry.id,
      name: def?.name || entry.name,
      icon: def?.icon || I(entry.icon),
      tint: def?.tint ?? entry.tint,
      color: def?.color ?? (entry.color as Color | null),
      installed: Boolean(probeSet.has(entry.id) || knownInstalled.get(entry.id) || cachedInstalled),
      run: launchRun,
    };
  });

  for (const extra of customKnown.values()) {
    entries.push(extra);
  }

  if (additive) {
    for (const prev of cachedEntries) {
      if (!prev?.id || !prev.installed || prev.id === "shell" || AGENT_DEFS[prev.id] || customKnown.has(prev.id)) {
        continue;
      }
      entries.push({
        id: prev.id,
        name: prev.name,
        icon: prev.icon,
        tint: prev.tint,
        color: prev.color,
        installed: true,
        run: prev.run || null,
      });
    }
  }

  if (opts?.reconcile === false) {
    const mk = normalizeMachineKey(machine);
    const prevPinned = cleanStringIdList(getSettings().pinnedAgentsByMachine?.[mk], MAX_PINNED_AGENTS);
    return applyPinState(entries, prevPinned);
  }

  return reconcileMachineAgentPins(machine, entries, { pruneMissing: opts?.reconcile !== "additive" });
}

export function toggleMachineAgentPin(
  machine: string | null | undefined,
  agentId: string,
  installedIds?: readonly string[]
): { ok: boolean; pinned: boolean; limitReached: boolean; pinnedIds: string[] } {
  const mk = normalizeMachineKey(machine);
  const id = String(agentId || "").trim();
  const s = getSettings();
  const cached = getCachedMachineAgents(machine);
  const hasKnownInstallList = installedIds !== undefined || cached !== null;
  const installedSet = new Set<string>(
    installedIds
      ? installedIds.map((x) => String(x || "").trim()).filter(Boolean)
      : (cached || []).filter((e) => e.installed).map((e) => e.id)
  );
  if (!id || id === "shell" || (hasKnownInstallList && !installedSet.has(id))) {
    const curPinned = cleanStringIdList(s.pinnedAgentsByMachine?.[mk], MAX_PINNED_AGENTS);
    return { ok: false, pinned: curPinned.includes(id), limitReached: false, pinnedIds: curPinned };
  }

  const curPinned = cleanStringIdList(s.pinnedAgentsByMachine?.[mk], MAX_PINNED_AGENTS).filter((x) =>
    hasKnownInstallList ? installedSet.has(x) : true
  );
  const curSeen = cleanStringIdList(s.seenInstalledAgentsByMachine?.[mk]);
  let nextPinned: string[];
  let pinnedNow = false;
  if (curPinned.includes(id)) {
    nextPinned = curPinned.filter((x) => x !== id);
    pinnedNow = false;
  } else if (curPinned.length >= MAX_PINNED_AGENTS) {
    return { ok: false, pinned: false, limitReached: true, pinnedIds: curPinned };
  } else {
    nextPinned = [...curPinned, id];
    pinnedNow = true;
  }

  const nextSeen = curSeen.includes(id) ? curSeen : [...curSeen, id];
  const pinMap = cloneStringArrayMap(s.pinnedAgentsByMachine, MAX_PINNED_AGENTS);
  if (nextPinned.length > 0) pinMap[mk] = nextPinned;
  else delete pinMap[mk];

  const seenMap = cloneStringArrayMap(s.seenInstalledAgentsByMachine);
  if (nextSeen.length > 0) seenMap[mk] = nextSeen;
  else delete seenMap[mk];

  updateSettings({ pinnedAgentsByMachine: pinMap, seenInstalledAgentsByMachine: seenMap });
  if (cached) {
    writeMachineAgentsCache(machine, applyPinState(cached, nextPinned));
  }
  return { ok: true, pinned: pinnedNow, limitReached: false, pinnedIds: nextPinned };
}

export function partitionMachineLauncherAgents(entries: readonly ResolvedMachineAgent[]): {
  pinned: ResolvedMachineAgent[];
  more: ResolvedMachineAgent[];
  installed: ResolvedMachineAgent[];
} {
  const installed = entries.filter((e) => e.installed);
  const pinned = installed
    .filter((e) => e.pinned)
    .sort((a, b) => a.pinIndex - b.pinIndex)
    .slice(0, MAX_PINNED_AGENTS);
  const pinIds = new Set(pinned.map((e) => e.id));
  const more = installed.filter((e) => !pinIds.has(e.id));
  return { pinned, more, installed };
}

/** The "no agent" choice of the launchers. */
export function shellAgentDef(c: ThemePalette): AgentDef {
  return { id: "shell", name: t("newThread.shell"), icon: I("terminal"), tint: true, color: c.muted };
}

/** Rows of `renderAgentMenu` in keyboard order. */
export function agentMenuKeys(agents: readonly AgentDef[]): string[] {
  return [...agents.map((a) => a.id), "shell"];
}

export function renderAgentMenu(
  c: ThemePalette,
  {
    idPrefix,
    agents,
    current,
    cursor,
    shortcut,
    scrollId,
    scroll,
    maxH,
    onPick,
  }: {
    idPrefix: string;
    agents: readonly AgentDef[];
    current: string;
    /** Key under the arrow keys, see `agentMenuKeys`. */
    cursor: string | null;
    shortcut: (id: string) => string | null;
    scrollId: string;
    scroll: ScrollHandle | null;
    maxH: number;
    onPick: (id: string, cx: Context) => void;
  }
): Element {
  const row = (a: AgentDef): Element =>
    zedMenuRow(c, {
      id: `${idPrefix}-${a.id}`,
      label: a.name,
      selectable: true,
      icon: renderAgentIcon(a, UI.icon, { c }),
      trailing: shortcut(a.id),
      cursor: cursor === a.id,
      current: current === a.id,
      onClick: (_e, cx) => onPick(a.id, cx),
    });
  const rows = agents.map(row);
  const shell = row(shellAgentDef(c));
  if (rows.length === 0) return zedMenuList([shell]);
  const room = Math.max(UI.listRowH * 2, maxH - 2 * UI.menuPadY - UI.listRowH - 5);
  const list = v_flex()
    .w_full()
    .flex_none()
    .when(rows.length * UI.listRowH > room, (el) => el.h(room));
  return zedMenuList([
    zedScrollRegion(list, scrollId, scroll, { trackScroll: true, bar: "fit", children: rows }),
    zedMenuSep(c),
    shell,
  ]);
}

/** One-click agent chips in a launch bar, at most. */
const LAUNCH_CHIP_LIMIT = 5;
/** A chip around its name: the inset + 14px icon + 6 + name + the inset. */
const LAUNCH_CHIP_PAD_W = 2 * UI.inset + 20;
const LAUNCH_START_W = 92;
/** The agent menu button without a name: its icon between two insets. */
const LAUNCH_MENU_W = 2 * UI.inset + UI.icon;
/** What the menu button grows by when it names the chosen agent. */
const LAUNCH_NAMED_MENU_W = 119;
/** Height of `renderLaunchBar`: two rows of flush controls. */
export const LAUNCH_BAR_H = 2 * UI.modalBarH;

/**
 * Agents of a launch bar `width` wide. Chips are the first ones that fit with their full names; the menu
 * holds only the others. When the chosen agent has no chip, the menu button names it and takes its room.
 * With room for one chip or none, the button alone is the control: a dropdown.
 * The menu never hides a single choice: beside Shell it holds at least one agent.
 * `complete`: every choice is a chip, Shell included, so there is no menu.
 */
export function splitLaunchAgents(
  agents: readonly AgentDef[],
  current: string,
  width: number
): { chips: readonly AgentDef[]; menu: readonly AgentDef[]; complete: boolean } {
  const chipW = (a: AgentDef): number => LAUNCH_CHIP_PAD_W + estimateTextW(a.name, UI.fsControl) * 1.05;
  if (agents.length <= LAUNCH_CHIP_LIMIT) {
    const every = [...agents, shellAgentDef(C())];
    // The last chip's own padding keeps its name clear of Start.
    const stripW = every.reduce((w, a) => w + chipW(a), 0);
    if (stripW <= width - LAUNCH_START_W) return { chips: every, menu: [], complete: true };
  }
  const all = agents.slice(0, Math.min(LAUNCH_CHIP_LIMIT, agents.length - 1));
  const fitting = (room: number): readonly AgentDef[] => {
    let left = room;
    const end = all.findIndex((a) => {
      left -= chipW(a);
      return left < 0;
    });
    return end < 0 ? all : all.slice(0, end);
  };
  const room = width - LAUNCH_START_W - LAUNCH_MENU_W;
  let chips = fitting(room);
  if (!chips.some((a) => a.id === current)) chips = fitting(room - LAUNCH_NAMED_MENU_W);
  if (chips.length < 2) chips = [];
  return { chips, menu: agents.filter((a) => !chips.includes(a)), complete: false };
}

/**
 * The controls that start a thread, the same in New thread and on Project home. First row: which checkout,
 * then `where`. Second row: which agent, then Start. Nothing in either row moves Start.
 */
export function renderLaunchBar(
  c: ThemePalette,
  {
    id,
    mode,
    modeEnabled,
    modeHint,
    onMode,
    where,
    chips,
    complete,
    agent,
    shortcut,
    nextHint = null,
    menuHint,
    menuOpen,
    onMenu,
    menuAnchor,
    menu,
    onAgent,
    enabled = true,
    startLabel,
    busy,
    canStart,
    onStart,
  }: {
    /** Prefix of the ids: `-mode`, `-chip-<agent>`, `-agent-toggle`, `-start`. */
    id: string;
    mode: "local" | "worktree";
    modeEnabled: boolean;
    /** What the choice means, or why there is none. */
    modeHint: string;
    onMode: (mode: "local" | "worktree", cx: Context) => void;
    where: ReadonlyArray<Element | null>;
    chips: readonly AgentDef[];
    complete: boolean;
    agent: AgentDef;
    shortcut: (id: string) => string | null;
    /** How to reach the next agent, for the tooltips. */
    nextHint?: string | null;
    menuHint: string;
    menuOpen: boolean;
    onMenu: (cx: Context) => void;
    menuAnchor: "top_left" | "top_right" | "bottom_right";
    /** The open menu, else null. */
    menu: Element | null;
    onAgent: (id: string, cx: Context) => void;
    enabled?: boolean;
    startLabel: string;
    busy: boolean;
    canStart: boolean;
    onStart: (cx: Context) => void;
  }
): Element {
  const chip = (def: AgentDef): Element => {
    const on = def.id === agent.id;
    const key = shortcut(def.id);
    return zedTab(
      h_flex()
        .flex_none()
        .h_full()
        .px(UI.inset)
        .gap(6)
        .items_center()
        .relative()
        .when(on, (el) => chosenLook(c, el, enabled))
        .hover((sh) => {
          if (!on && enabled) sh.bg(c.segHover);
        })
        .tooltip([key ? t("common.withKey", { name: def.name, key }) : def.name, nextHint].filter(Boolean).join(" · "))
        .child(
          div()
            .flex_none()
            .child(renderAgentIcon(on && def.id === "shell" ? { ...def, color: c.fg } : def, UI.icon, { c }))
        )
        .child(
          flexTruncateText(def.name, {
            size: UI.fsControl,
            weight: "medium",
            color: !enabled ? c.disabled : on ? c.fg : c.muted,
            flex: false,
          })
        ),
      {
        id: `${id}-chip-${def.id}`,
        label: def.name,
        selected: on,
        enabled,
        cursorPointer: enabled,
        onClick: (_e, cx) => onAgent(def.id, cx),
      }
    );
  };
  const named = !chips.some((a) => a.id === agent.id);
  const menuButton = (): Element =>
    zedInteractive(
      h_flex()
        .flex_none()
        .h_full()
        .px(UI.inset)
        .gap(6)
        .items_center()
        .justify_center()
        .relative()
        .when(named && !menuOpen, (el) => chosenLook(c, el, enabled))
        .when(menuOpen, (el) => el.bg(c.hover))
        .hover((sh) => {
          if (enabled && !menuOpen && !named) sh.bg(c.segHover);
        })
        .tooltip(menuHint)
        .when(!named, (el) =>
          el.child(
            svg(I("more-horizontal"))
              .size(UI.icon)
              .text_color(enabled ? c.muted : c.disabled)
          )
        )
        .when(named, (el) =>
          el
            .child(
              div()
                .flex_none()
                .child(renderAgentIcon(agent, UI.icon, { c }))
            )
            .child(
              flexTruncateText(agent.name, {
                size: UI.fsControl,
                weight: "medium",
                color: enabled ? c.fg : c.disabled,
                flex: false,
                maxW: 96,
              })
            )
            .child(
              svg(I(menuOpen ? "chevron-up" : "chevron-down"))
                .size(UI.iconXs)
                .flex_none()
                .text_color(c.dim)
            )
        ),
      {
        id: `${id}-agent-toggle`,
        role: "button",
        label: `${t("newThread.chooseAgent")} · ${agent.name}`,
        meta: { expanded: menuOpen },
        enabled,
        cursorPointer: enabled,
        onClick: (_e, cx) => onMenu(cx),
      }
    );
  return v_flex()
    .id(`${id}-launch`)
    .w_full()
    .min_w(0)
    .child(
      h_flex()
        .w_full()
        .min_w(0)
        .h(UI.modalBarH)
        .border_b(1)
        .border_color(c.border)
        .items_center()
        .child(
          h_flex()
            .id(`${id}-mode-slot`)
            .flex_none()
            .h_full()
            .when(!modeEnabled, (el) => el.tooltip(modeHint))
            .child(
              zedSeg(
                c,
                `${id}-mode`,
                [
                  {
                    value: "local",
                    label: t("newThread.modeLocalShort"),
                    tooltip: modeEnabled ? modeHint : null,
                  },
                  {
                    value: "worktree",
                    label: t("newThread.modeWorktreeShort"),
                    tooltip: modeEnabled ? modeHint : null,
                  },
                ],
                mode,
                onMode,
                { enabled: modeEnabled, plain: true, flush: true }
              )
            )
        )
        .children(where.filter((el) => el !== null))
    )
    .child(
      h_flex()
        .w_full()
        .min_w(0)
        .h(UI.modalBarH)
        .items_center()
        // No track, like the checkout choice above: the name field and Start lead here.
        .child(
          h_flex()
            .id(`${id}-agents`)
            .flex_initial()
            .min_w(0)
            .h_full()
            .items_center()
            .when(chips.length > 0, (row) =>
              row.child(
                h_flex()
                  .id(`${id}-chips`)
                  .flex_initial()
                  .min_w(0)
                  .h_full()
                  .items_center()
                  .overflow_hidden()
                  .children(chips.map(chip))
              )
            )
            // Outside the clipping chips, so it is always in view.
            .when(!complete, (row) =>
              row.child(
                Popup.new(`${id}-agent-pop`, menuButton())
                  .flex_none()
                  .h_full()
                  .anchor(menuAnchor)
                  .when(menu !== null, (p) => p.content(menu!))
              )
            )
        )
        .child(div().flex_1())
        .child(
          zedBtn(c, {
            id: `${id}-start`,
            label: startLabel,
            icon: "play",
            kbd: "↵",
            variant: "primary",
            flush: true,
            minW: LAUNCH_START_W,
            busy,
            disabled: !canStart,
            onClick: (_e, cx) => onStart(cx),
          })
        )
    );
}

/** The branch of the current checkout, right after the checkout choice of a launch bar. */
export function checkoutBranchMark(
  c: ThemePalette,
  { id, branch, tooltip, maxW }: { id: string; branch: string; tooltip: string; maxW: number }
): Element {
  return h_flex()
    .id(id)
    .flex_initial()
    .min_w(0)
    .max_w(maxW)
    .pl(UI.inset)
    .gap(6)
    .items_center()
    .tooltip(tooltip)
    .child(svg(I("git-branch")).size(UI.iconSm).flex_none().text_color(c.dim))
    .child(flexTruncateText(branch, { size: UI.fsSub, color: c.muted, flex: false }));
}

/** After the branch in a launch bar while the current checkout has uncommitted changes. */
export function sharedChangesNote(c: ThemePalette, id: string): Element {
  // Wider than the gaps before it: a remark about the choice, not a third option.
  return h_flex()
    .id(id)
    .flex_initial()
    .min_w(0)
    .pl(16)
    .tooltip(t("projectHome.dirtyFiles"))
    .child(flexTruncateText(t("newThread.sharesChanges"), { size: UI.fsSub, color: c.dim, flex: false }));
}

/** A path to show: from `~` inside the home of its own `machine`, whole when that home is unknown.
 *  Tooltips and copy take the path itself. */
export function shortFolder(folder: string | null | undefined, machine: string | null = null): string {
  const path = normalizeFolderPath(folder || "");
  const base = getCachedMachineHome(machine);
  if (!base || base === "/") return path;
  if (path === base) return "~";
  return path.startsWith(`${base}/`) ? `~${path.slice(base.length)}` : path;
}

/** Height of the window in layout pixels, 0 while unknown. */
export function viewportHeight(): number {
  const host = globalThis as { window?: { viewport_size?: () => { width: number; height: number } } };
  return Number(host.window?.viewport_size?.()?.height || 0) / hostZoom();
}

/**
 * Height of a launch dialog: what its content needs between `min` and `max`, at most 75% of the
 * window, and always inside the window. Read on every render, so a resize refits an open dialog.
 */
export function launchDialogHeight(need: number, min: number, max: number): number {
  const winH = viewportHeight();
  const wanted = Math.min(max, need);
  const h = winH > 0 ? Math.min(Math.max(min, Math.min(wanted, winH * 0.75)), winH - 48) : Math.max(min, wanted);
  return Math.max(200, Math.floor(h));
}

export const SCRATCH_PROJECT_KEY = "__no_project__";

function oklchToLinearRgb(L: number, CVal: number, hDeg: number): [number, number, number] {
  const rad = (Number(hDeg) * Math.PI) / 180;
  const a = Number(CVal) * Math.cos(rad);
  const b = Number(CVal) * Math.sin(rad);
  const l_ = Number(L) + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = Number(L) - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = Number(L) - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  return [
    +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

export function oklchToHex(L: number, CVal: number, hDeg: number): Color {
  const [lr, lg, lb] = oklchToLinearRgb(L, CVal, hDeg);
  const toSrgb = (x: number): number => {
    const cl = Math.max(0, Math.min(1, x));
    return cl <= 0.0031308 ? 12.92 * cl : 1.055 * cl ** (1 / 2.4) - 0.055;
  };
  const byteHex = (v: number): string =>
    Math.round(toSrgb(v) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${byteHex(lr)}${byteHex(lg)}${byteHex(lb)}` as Color;
}

export function oklchToHexSafe(L: number, maxC: number, hDeg: number): Color {
  let lo = 0;
  let hi = Math.max(0, maxC);
  for (let i = 0; i < 18; i++) {
    const mid = 0.5 * (lo + hi);
    const [r, g, b] = oklchToLinearRgb(L, mid, hDeg);
    if (r >= 0 && r <= 1 && g >= 0 && g <= 1 && b >= 0 && b <= 1) lo = mid;
    else hi = mid;
  }
  return oklchToHex(L, lo, hDeg);
}

interface PaletteEntry {
  hex: Color;
  hue: number;
  ring: number;
}

export const CURATED_PROJECT_HUES = [
  18, 34, 50, 66, 138, 154, 174, 194, 214, 234, 252, 272, 294, 316, 338, 355,
] as const;

const PROJECT_RING1_ENTRIES: PaletteEntry[] = CURATED_PROJECT_HUES.map((hue) => ({
  hex: oklchToHexSafe(0.62, 0.16, hue),
  hue,
  ring: 1,
}));

const PROJECT_RING2_ENTRIES: PaletteEntry[] = CURATED_PROJECT_HUES.map((h) => {
  const hue = (h + 6) % 360;
  return { hex: oklchToHexSafe(0.54, 0.14, hue), hue, ring: 2 };
});

export const PROJECT_RING1_COLORS: Color[] = PROJECT_RING1_ENTRIES.map((e) => e.hex);
export const PROJECT_RING2_COLORS: Color[] = PROJECT_RING2_ENTRIES.map((e) => e.hex);
export const PROJECT_PALETTE: Color[] = [...PROJECT_RING1_COLORS, ...PROJECT_RING2_COLORS];
export const PROJECT_QUICK_SWATCHES: Color[] = [0, 2, 4, 6, 8, 10, 12, 14].map((idx) => PROJECT_RING1_COLORS[idx]);
const MONOGRAM_COLORS: Color[] = PROJECT_RING1_COLORS;

function fnv1aHash(str: unknown): number {
  let h = 2166136261;
  const s = String(str || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

function hash32(str: unknown): number {
  let h = 2166136261;
  const s = String(str || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

function hexApproxHue(hex: unknown): number | null {
  const m = String(hex || "")
    .trim()
    .match(/^#?([0-9a-f]{6})$/i);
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

const ALL_PROJECT_PALETTE_ENTRIES: PaletteEntry[] = [...PROJECT_RING1_ENTRIES, ...PROJECT_RING2_ENTRIES];
const HEX_TO_HUE = new Map<string, number>(ALL_PROJECT_PALETTE_ENTRIES.map((e) => [e.hex.toLowerCase(), e.hue]));

export function pickDistinctProjectColor(existingColors: Array<string | null | undefined> = [], seed = ""): Color {
  const usedList = (Array.isArray(existingColors) ? existingColors : [])
    .filter(Boolean)
    .map((x) => String(x).toLowerCase());
  const usedSet = new Set(usedList);
  const usedHues = usedList.map((hx) => HEX_TO_HUE.get(hx) ?? hexApproxHue(hx)).filter((h): h is number => h != null);

  const pickBest = (candidates: PaletteEntry[]): Color | null => {
    if (candidates.length === 0) return null;
    if (usedHues.length === 0) {
      return candidates[fnv1aHash(seed) % candidates.length].hex;
    }
    let bestScore = -1;
    let best: PaletteEntry[] = [];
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
  if (ring1Unused.length > 0) return pickBest(ring1Unused)!;
  const ring2Unused = PROJECT_RING2_ENTRIES.filter((e) => !usedSet.has(e.hex.toLowerCase()));
  if (ring2Unused.length > 0) return pickBest(ring2Unused)!;

  const counts = new Map<string, number>();
  for (const hx of usedList) counts.set(hx, (counts.get(hx) || 0) + 1);
  let minCount = Infinity;
  for (const e of ALL_PROJECT_PALETTE_ENTRIES) {
    const c = counts.get(e.hex.toLowerCase()) || 0;
    if (c < minCount) minCount = c;
  }
  const leastUsed = ALL_PROJECT_PALETTE_ENTRIES.filter((e) => (counts.get(e.hex.toLowerCase()) || 0) === minCount);
  return leastUsed[fnv1aHash(seed) % leastUsed.length].hex;
}

export function isHomeFolder(folder: string | null | undefined, machineHome: string | null = null): boolean {
  const norm = normalizeFolderPath(folder || "");
  if (!norm) return false;
  if (norm === "~") return true;
  const localHome = normalizeFolderPath(home() || "");
  if (localHome && norm === localHome) return true;
  const mh = normalizeFolderPath(machineHome || "");
  if (mh && norm === mh) return true;
  return /^\/(Users|home)\/[^/]+$/.test(norm) || /^[a-zA-Z]:\/(?:Users|home)\/[^/]+$/i.test(norm);
}

function normalizeResolvedHome(rawHome: string | null | undefined): string {
  const norm = normalizeFolderPath(rawHome || "");
  return norm && norm !== "~" ? norm : "";
}

function cacheMachineHome(on: string | null | undefined, rawHome: string | null | undefined): void {
  const mk = normalizeMachineKey(on);
  if (mk === "local") return;
  const h = normalizeResolvedHome(rawHome);
  if (!h) return;
  _daemonHomeCache.set(mk, h);
  const prev = (shared("keep.machineHomes") as Record<string, string> | null) || {};
  if (prev[mk] !== h) {
    setShared("keep.machineHomes", { ...prev, [mk]: h });
  }
}

export function getCachedMachineHome(machine: string | null | undefined): string {
  const mk = normalizeMachineKey(machine);
  if (mk === "local") return normalizeResolvedHome(home() || "");
  const cached = normalizeResolvedHome(_daemonHomeCache.get(mk));
  if (cached) return cached;
  return normalizeResolvedHome((shared("keep.machineHomes") as Record<string, string> | null)?.[mk]);
}

function matchesConfiguredBasePrefix(
  normFolder: string,
  settingVal: string | null | undefined,
  machine: string | null = null,
  machineHome: string | null = null
): string | null {
  const custom = normalizeFolderPath(settingVal || "");
  if (!custom) return null;
  const targetHome = normalizeResolvedHome(machineHome) || getCachedMachineHome(machine);
  const exp =
    custom === "~"
      ? targetHome
      : custom.startsWith("~/")
        ? targetHome
          ? `${targetHome === "/" ? "" : targetHome}/${custom.slice(2)}`
          : ""
        : custom;
  const cNorm = canonicalComparePath(normFolder, machine);
  const cBase = canonicalComparePath(exp, machine);
  if (cBase && cBase !== "/") {
    if (cNorm === cBase) return "";
    const prefix = cBase.endsWith("/") ? cBase : `${cBase}/`;
    if (cNorm.startsWith(prefix)) return cNorm.slice(prefix.length);
  }
  if (custom.startsWith("~/") && (!machine || !targetHome)) {
    const rel = custom.slice(1);
    if (rel && rel !== "/") {
      const homeRootMatch = normFolder.match(
        /^(\/(?:Users|home|var\/home)\/[^/]+|\/root|[a-zA-Z]:\/(?:Users|home)\/[^/]+)(\/.*)?$/i
      );
      if (homeRootMatch) {
        const tail = homeRootMatch[2] || "";
        if (tail === rel) return "";
        if (tail.startsWith(`${rel}/`)) return tail.slice(rel.length + 1);
      }
    }
  }
  return null;
}

export function isScratchFolder(
  folder: string | null | undefined,
  settings: KeepSettings | null = null,
  machine: string | null = null,
  machineHome: string | null = null
): boolean {
  const norm = normalizeFolderPath(folder || "");
  if (!norm) return false;
  if (/(^|\/)\.(herdr|keep)\/scratch(\/|$)/.test(norm)) return true;
  const ms = isResolvedSettingsFor(settings, machine)
    ? settings
    : settings && !settings.machineSettings && !("worktreeBaseDir" in settings)
      ? settings
      : getMachineSettings(machine, settings);
  return matchesConfiguredBasePrefix(norm, ms?.scratchBaseDir, machine, machineHome) !== null;
}

export function extractWorktreeRepoName(
  folder: string | null | undefined,
  settings: KeepSettings | null = null,
  machine: string | null = null,
  machineHome: string | null = null
): string | null {
  const norm = normalizeFolderPath(folder || "");
  if (!norm) return null;
  const wtMatch = norm.match(/\/\.keep-worktrees\/([^/]+)\//);
  if (wtMatch) return wtMatch[1];
  const ms = isResolvedSettingsFor(settings, machine) ? settings : getMachineSettings(machine, settings);
  const rel = matchesConfiguredBasePrefix(norm, ms?.worktreeBaseDir, machine, machineHome);
  if (rel) {
    const first = rel.split("/").filter(Boolean)[0];
    if (first) return first;
  }
  return null;
}

export function isManagedWorktreePath(
  folder: string | null | undefined,
  settings: KeepSettings | null = null,
  machine: string | null = null,
  machineHome: string | null = null
): boolean {
  const norm = normalizeFolderPath(folder || "");
  if (!norm) return false;
  if (norm.includes("/.keep-worktrees/") || norm.endsWith("/.keep-worktrees")) return true;
  const ms = isResolvedSettingsFor(settings, machine) ? settings : getMachineSettings(machine, settings);
  return matchesConfiguredBasePrefix(norm, ms?.worktreeBaseDir, machine, machineHome) !== null;
}

/** Same value as `DORMANT_PREVIEW_LINE_CAP` in the daemon. An older one sends at most 14. */
export const DORMANT_PREVIEW_LINES = 20;

export function codePointSlice(str: unknown, start = 0, end: number | undefined = undefined): string {
  const chars = Array.from(String(str ?? ""));
  return chars.slice(start, end).join("");
}

export function firstCodePoint(str: unknown): string {
  const it = String(str ?? "")[Symbol.iterator]();
  const first = it.next();
  return first.done ? "" : first.value;
}

export function stripAnsiAndControls(raw: unknown): string {
  const input = String(raw ?? "");
  const line: string[] = [];
  let col = 0;
  let i = 0;
  while (i < input.length) {
    const code = input.charCodeAt(i);
    if (code === 0x1b) {
      i++;
      if (i >= input.length) break;
      const next = input[i];
      if (next === "[") {
        i++;
        let param = "";
        while (i < input.length) {
          const c = input.charCodeAt(i);
          if (c >= 0x40 && c <= 0x7e) {
            if (input[i] === "K") {
              const mode = param === "" ? 0 : parseInt(param, 10);
              if (mode === 0) line.length = Math.min(col, line.length);
              else if (mode === 2) {
                line.length = 0;
                col = 0;
              }
            }
            i++;
            break;
          }
          param += input[i++];
        }
      } else if (next === "]") {
        i++;
        while (i < input.length) {
          if (input.charCodeAt(i) === 0x07) {
            i++;
            break;
          }
          if (input.charCodeAt(i) === 0x1b && input[i + 1] === "\\") {
            i += 2;
            break;
          }
          i++;
        }
      } else {
        i++;
      }
      continue;
    }
    if (code === 0x0d) {
      col = 0;
      i++;
      continue;
    }
    if (code === 0x08) {
      if (col > 0) col--;
      i++;
      continue;
    }
    if (code === 0x09) {
      const nextStop = col + (8 - (col % 8));
      while (col < nextStop) {
        if (col < line.length) line[col] = " ";
        else line.push(" ");
        col++;
      }
      i++;
      continue;
    }
    if (code < 0x20 || code === 0x7f) {
      i++;
      continue;
    }
    const cp = input.codePointAt(i) ?? 0;
    const ch = String.fromCodePoint(cp);
    i += ch.length;
    while (line.length < col) line.push(" ");
    if (col < line.length) line[col] = ch;
    else line.push(ch);
    col++;
  }
  return line.join("").replace(/[ \t]+$/g, "");
}

function isCjkCodePoint(ch: string): boolean {
  if (!ch) return false;
  const cp = ch.codePointAt(0);
  if (cp == null) return false;
  return (
    (cp >= 0x1100 && cp <= 0x11ff) ||
    (cp >= 0x3040 && cp <= 0x30ff) ||
    (cp >= 0x3130 && cp <= 0x318f) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff)
  );
}

export function projectMonogram(name: unknown, colorOverride: Color | null = null): { code: string; color: Color } {
  const clean = String(name || "").trim();
  if (!clean) return { code: "PR", color: colorOverride || MONOGRAM_COLORS[0] };
  const parts = clean.split(/[-_\s/]+/).filter(Boolean);
  let code = "";
  if (parts.length >= 2) {
    code = (firstCodePoint(parts[0]) + firstCodePoint(parts[1])).toUpperCase();
  } else {
    const first = firstCodePoint(clean);
    code = isCjkCodePoint(first) ? first : codePointSlice(clean, 0, 2).toUpperCase();
  }
  const color = colorOverride || MONOGRAM_COLORS[fnv1aHash(clean) % MONOGRAM_COLORS.length];
  return { code, color };
}

export const PROJECT_CUSTOM_ICONS = [
  "cpu",
  "server",
  "hard-drive",
  "files",
  "sliders",
  "terminal",
  "folder-git",
  "sparkles",
  "git-branch",
  "home",
] as const;
const PROJECT_CUSTOM_ICON_SET = new Set<string>(PROJECT_CUSTOM_ICONS);

export const PROJECT_SIGIL_ICONS = [
  "sigil-01",
  "sigil-02",
  "sigil-03",
  "sigil-04",
  "sigil-05",
  "sigil-06",
  "sigil-07",
  "sigil-08",
  "sigil-09",
  "sigil-10",
  "sigil-11",
  "sigil-12",
  "sigil-13",
  "sigil-14",
  "sigil-15",
  "sigil-16",
] as const;

type FaviconPlateMode = "self" | "light-plate" | "dark-plate" | "mid-plate" | "raised";

type FaviconCacheEntry = {
  status: "checking" | "ready" | "missing";
  localPath?: string;
  plateMode?: FaviconPlateMode;
  checkedAt: number;
};

const _faviconCache = new Map<string, FaviconCacheEntry>();

export function clearFaviconCache(): void {
  _faviconCache.clear();
}

function bumpFaviconRev(): void {
  const next = (Number(shared("keep.faviconRev") || 0) || 0) + 1;
  setShared("keep.faviconRev", next);
}

function hexRelLuminance(hex: string): number | null {
  const clean = hex.replace("#", "").trim();
  const full =
    clean.length === 3
      ? clean
          .split("")
          .map((c) => c + c)
          .join("")
      : clean.slice(0, 6);
  if (full.length !== 6) return null;
  const n = parseInt(full, 16);
  if (Number.isNaN(n)) return null;
  const lin = (ch: number) => {
    const s = ch / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
}

function stripDarkMediaBlocks(src: string): string {
  const re = /@media\s*\([^)]*prefers-color-scheme\s*:\s*dark[^)]*\)\s*\{/gi;
  let out = "";
  let cursor = 0;
  let m: RegExpExecArray | null = re.exec(src);
  while (m !== null) {
    out += src.slice(cursor, m.index);
    let i = m.index + m[0].length;
    let depth = 1;
    let quote = "";
    while (i < src.length && depth > 0) {
      const ch = src[i];
      if (quote) {
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
      }
      i++;
    }
    cursor = i;
    re.lastIndex = i;
    m = re.exec(src);
  }
  return out + src.slice(cursor);
}

export function classifySvgPlateMode(svgText: string): FaviconPlateMode {
  const sample = String(svgText || "").slice(0, 8192);
  const lower = sample.toLowerCase();
  if (!lower.includes("<svg")) return "raised";
  // Strip @media (prefers-color-scheme: dark) blocks because GPUI image() rasterizes default rules
  const withoutDarkMedia = stripDarkMediaBlocks(sample);
  // Self-contained tile if a leading <rect> paints a non-transparent full/near-full background
  const firstShape = withoutDarkMedia.match(/<(rect|path|circle|polygon|ellipse)\b([^>]*)>/i);
  if (firstShape && firstShape[1].toLowerCase() === "rect") {
    const attrs = firstShape[2];
    const fillMatch = attrs.match(/\bfill\s*=\s*["']([^"']+)["']/i);
    const wMatch = attrs.match(/\bwidth\s*=\s*["']([^"']+)["']/i);
    const hMatch = attrs.match(/\bheight\s*=\s*["']([^"']+)["']/i);
    const fillVal = fillMatch ? fillMatch[1].trim().toLowerCase() : "";
    const wVal = wMatch ? wMatch[1].trim() : "";
    const hVal = hMatch ? hMatch[1].trim() : "";
    const hasBgFill = fillVal && fillVal !== "none" && fillVal !== "transparent";
    let isFullRect = false;
    if (wVal === "100%" && hVal === "100%") {
      isFullRect = true;
    } else if (!wVal.endsWith("%") && !hVal.endsWith("%")) {
      const rw = parseFloat(wVal);
      const rh = parseFloat(hVal);
      if (Number.isFinite(rw) && Number.isFinite(rh) && rw > 0 && rh > 0) {
        const svgOpen = withoutDarkMedia.match(/<svg\b([^>]*)>/i)?.[1] || "";
        const vbMatch = svgOpen.match(
          /\bviewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*["']/i
        );
        let refW = vbMatch ? parseFloat(vbMatch[1]) : NaN;
        let refH = vbMatch ? parseFloat(vbMatch[2]) : NaN;
        if (!(refW > 0 && refH > 0)) {
          const swMatch = svgOpen.match(/\bwidth\s*=\s*["']([\d.]+)/i);
          const shMatch = svgOpen.match(/\bheight\s*=\s*["']([\d.]+)/i);
          refW = swMatch ? parseFloat(swMatch[1]) : NaN;
          refH = shMatch ? parseFloat(shMatch[1]) : NaN;
        }
        if (refW > 0 && refH > 0) {
          isFullRect = rw >= refW * 0.8 && rh >= refH * 0.8;
        } else {
          isFullRect = rw >= 14 && rh >= 14 && Math.min(rw, rh) / Math.max(rw, rh) >= 0.7;
        }
      }
    }
    if (hasBgFill && isFullRect) {
      return "self";
    }
  }
  const hexes = withoutDarkMedia.match(/#(?:[0-9a-f]{3}|[0-9a-f]{6})\b/gi) || [];
  let hasDark = /\bcurrentcolor\b/i.test(withoutDarkMedia);
  let hasLight = false;
  let hasMid = false;
  for (const hx of hexes) {
    const lum = hexRelLuminance(hx);
    if (lum == null) continue;
    if (lum < 0.16) hasDark = true;
    else if (lum > 0.72) hasLight = true;
    else hasMid = true;
  }
  if (hasDark && !hasLight) return "light-plate";
  if (hasLight && !hasDark) return "dark-plate";
  if (hasMid || (hasDark && hasLight)) return "mid-plate";
  return "raised";
}

async function detectCachedAssetPlateMode(fullPath: string, relPath: string): Promise<FaviconPlateMode> {
  if (!relPath.toLowerCase().endsWith(".svg")) return "self";
  try {
    if (typeof fs?.readFile === "function") {
      const txt = await fs.readFile(fullPath, "utf8");
      if (typeof txt === "string") return classifySvgPlateMode(txt);
    }
  } catch {}
  return "raised";
}

function resolveVerifiedFaviconInfo(
  faviconPath: string | null | undefined,
  machine: string | null | undefined = null
): { path: string; plateMode: FaviconPlateMode } | null {
  const raw = String(faviconPath || "").trim();
  if (!raw || /^(?:https?:|data:)/i.test(raw)) return null;
  if (typeof checking === "function" && checking()) return null;
  // Subscribe calling view to reactive favicon availability updates
  void shared("keep.faviconRev");
  const baseApp = String(appHome() || "").replace(/[\\/]+$/, "");
  const cleanMachine = machine && String(machine).trim() ? String(machine).trim() : null;
  const cacheKey = `${cleanMachine || "local"}::${baseApp}::${raw}`;
  const cached = _faviconCache.get(cacheKey);
  if (cached) {
    if (cached.status === "ready" && cached.localPath) {
      return { path: cached.localPath, plateMode: cached.plateMode || "raised" };
    }
    if (cached.status === "checking") return null;
    const retryMs = cleanMachine ? 60_000 : 30_000;
    if (Date.now() - cached.checkedAt < retryMs) return null;
  }

  if (!cleanMachine) {
    const checkPath = raw.startsWith("/") ? raw : baseApp ? `${baseApp}/${raw}` : "";
    if (!checkPath || typeof fs?.exists !== "function") return null;
    _faviconCache.set(cacheKey, { status: "checking", checkedAt: Date.now() });
    void (async () => {
      try {
        const ok = await fs.exists(checkPath);
        if (ok) {
          const plateMode = await detectCachedAssetPlateMode(checkPath, raw);
          _faviconCache.set(cacheKey, { status: "ready", localPath: raw, plateMode, checkedAt: Date.now() });
        } else {
          _faviconCache.set(cacheKey, { status: "missing", checkedAt: Date.now() });
        }
        bumpFaviconRev();
      } catch {
        _faviconCache.set(cacheKey, { status: "missing", checkedAt: Date.now() });
      }
    })();
    return null;
  }

  if (!raw.startsWith("keep-favicons/")) return null;
  const fname = raw.slice("keep-favicons/".length);
  if (!fname || fname.includes("/") || fname.includes("\\") || fname.includes("..")) return null;
  const machineSlug = cleanMachine.replace(/[^a-zA-Z0-9_-]/g, "-") || "peer";
  const peerRel = `keep-favicons/peer-${machineSlug}-${fname}`;
  const fullPeer = baseApp ? `${baseApp}/${peerRel}` : "";

  _faviconCache.set(cacheKey, { status: "checking", checkedAt: Date.now() });
  void (async () => {
    try {
      if (fullPeer && typeof fs?.exists === "function" && (await fs.exists(fullPeer))) {
        const plateMode = await detectCachedAssetPlateMode(fullPeer, peerRel);
        _faviconCache.set(cacheKey, { status: "ready", localPath: peerRel, plateMode, checkedAt: Date.now() });
        bumpFaviconRev();
        return;
      }
      if (!isMachineOnline(cleanMachine)) {
        _faviconCache.set(cacheKey, { status: "missing", checkedAt: Date.now() });
        return;
      }
      const res = (await sendDaemonRpc((c) => c.syncProjectFavicon(cleanMachine, raw))) as Record<string, any> | null;
      if (res?.ok && res.localPath) {
        const localRel = String(res.localPath);
        const fullSynced = baseApp ? `${baseApp}/${localRel}` : "";
        const plateMode = fullSynced ? await detectCachedAssetPlateMode(fullSynced, localRel) : "raised";
        _faviconCache.set(cacheKey, { status: "ready", localPath: localRel, plateMode, checkedAt: Date.now() });
        bumpFaviconRev();
      } else {
        _faviconCache.set(cacheKey, { status: "missing", checkedAt: Date.now() });
      }
    } catch {
      _faviconCache.set(cacheKey, { status: "missing", checkedAt: Date.now() });
    }
  })();
  return null;
}

export function resolveVerifiedFaviconPath(
  faviconPath: string | null | undefined,
  machine: string | null | undefined = null
): string | null {
  return resolveVerifiedFaviconInfo(faviconPath, machine)?.path ?? null;
}

const _plateColorCache = new Map<string, { plateBg: Color; ink: Color }>();

export function deriveProjectPlateColors(
  colorOverride: Color | null | undefined,
  seedHash: number,
  isDark: boolean
): { plateBg: Color; ink: Color } {
  const clean = colorOverride ? String(colorOverride).trim().toLowerCase() : "";
  const curatedIdx = (seedHash >>> 0) % CURATED_PROJECT_HUES.length;
  const cacheKey = `${isDark ? 1 : 0}|${clean}|${curatedIdx}`;
  const hit = _plateColorCache.get(cacheKey);
  if (hit) return hit;
  const knownHue = clean ? HEX_TO_HUE.get(clean) : undefined;
  const approxHue = !knownHue && clean ? hexApproxHue(clean) : null;
  const hue = knownHue ?? approxHue ?? CURATED_PROJECT_HUES[curatedIdx];
  const res = isDark
    ? {
        plateBg: oklchToHexSafe(0.31, 0.055, hue),
        ink: oklchToHexSafe(0.88, 0.11, hue),
      }
    : {
        plateBg: oklchToHexSafe(0.895, 0.042, hue),
        ink: oklchToHexSafe(0.39, 0.14, hue),
      };
  if (_plateColorCache.size >= 512) _plateColorCache.clear();
  _plateColorCache.set(cacheKey, res);
  return res;
}

export function renderProjectIcon(
  projectName: unknown,
  {
    isScratch = false,
    size = 16,
    c = null,
    opacity = 1,
    color = null,
    faviconPath = null,
    faviconMachine = null,
    icon = null,
    seed = null,
    showFavicons = null,
  }: {
    isScratch?: boolean;
    size?: number;
    c?: ThemePalette | null;
    opacity?: number;
    color?: Color | null;
    faviconPath?: string | null;
    faviconMachine?: string | null;
    icon?: string | null;
    seed?: string | null;
    showFavicons?: boolean | null;
  } = {}
): Element {
  const pal = c || C();
  const r = Math.max(3, Math.round(size * 0.25));
  const rawIcon = typeof icon === "string" && icon.trim() ? icon.trim() : null;
  const cleanIcon = rawIcon && PROJECT_CUSTOM_ICON_SET.has(rawIcon) ? rawIcon : null;
  const seedStr = String(seed || projectName || "project").trim() || "project";
  const seedHash = hash32(seedStr);
  const allowFavicons =
    showFavicons !== null && showFavicons !== undefined
      ? Boolean(showFavicons)
      : getSettings().showRepoFavicons !== false;
  const verifiedFav =
    !isScratch && !cleanIcon && allowFavicons ? resolveVerifiedFaviconInfo(faviconPath, faviconMachine) : null;

  let el: Element;
  if (isScratch) {
    el = svg(I("message-square-dashed")).w(size).h(size).flex_none().text_color(pal.dim);
  } else if (cleanIcon) {
    const plate = deriveProjectPlateColors(color, seedHash, pal.isDark);
    const icoSz = Math.max(9, Math.round(size * 0.65));
    el = div()
      .w(size)
      .h(size)
      .flex_none()
      .rounded(r)
      .bg(plate.plateBg)
      .flex()
      .items_center()
      .justify_center()
      .child(svg(I(cleanIcon)).w(icoSz).h(icoSz).flex_none().text_color(plate.ink));
  } else if (verifiedFav) {
    if (verifiedFav.plateMode === "self") {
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
        .child(image(verifiedFav.path).w(size).h(size).flex_none());
    } else {
      const plateBg: Color =
        verifiedFav.plateMode === "light-plate"
          ? pal.isDark
            ? "#eef1f6"
            : pal.raised
          : verifiedFav.plateMode === "dark-plate" || verifiedFav.plateMode === "mid-plate"
            ? pal.isDark
              ? pal.raised
              : "#181d27"
            : pal.raised;
      const pad = size >= 20 ? 2 : 1;
      const innerSz = Math.max(10, size - pad * 2);
      el = div()
        .w(size)
        .h(size)
        .flex_none()
        .rounded(r)
        .bg(plateBg)
        .overflow_hidden()
        .flex()
        .items_center()
        .justify_center()
        .child(image(verifiedFav.path).w(innerSz).h(innerSz).flex_none());
    }
  } else {
    const plate = deriveProjectPlateColors(color, seedHash, pal.isDark);
    const sigilSlug = PROJECT_SIGIL_ICONS[(seedHash >>> 16) % PROJECT_SIGIL_ICONS.length];
    const icoSz = Math.max(10, Math.round(size * 0.72));
    el = div()
      .w(size)
      .h(size)
      .flex_none()
      .rounded(r)
      .bg(plate.plateBg)
      .flex()
      .items_center()
      .justify_center()
      .child(svg(I(sigilSlug)).w(icoSz).h(icoSz).flex_none().text_color(plate.ink));
  }
  return opacity < 1 ? el.opacity(opacity) : el;
}

/** Em widths of the UI font where they differ from the usual 0.545. */
const NARROW_WIDTHS: Record<string, number> = {};
for (const [chars, em] of [
  ["il.,:;'|!j", 0.25],
  [" ", 0.27],
  ["ftrI()[]-/·", 0.36],
  ["ABCDEFGHJKLNOPQRSTUVXYZ&@%", 0.66],
  ["mwMW", 0.85],
] as const) {
  for (const chr of chars) NARROW_WIDTHS[chr] = em;
}

/** Marks a pinned thread: in every row it stands in the right cluster, just before the status. */
export function renderPinMark(c: ThemePalette): Element {
  // Host icons take no tooltip, so the box around them carries it.
  return div()
    .flex_none()
    .tooltip(t("sidebar.pinned"))
    .child(svg(I("pin")).size(UI.iconXs).text_color(c.dim));
}

/** A thread's state at the right of its row: icon, then label, wherever threads are listed. */
export function renderThreadStatus(
  c: ThemePalette,
  {
    id = null,
    icon,
    color,
    label = null,
    labelColor = color,
    tooltip = null,
    blink = false,
  }: {
    /** Required with `tooltip`. */
    id?: string | null;
    icon: string;
    color: Color;
    label?: string | null;
    labelColor?: Color;
    tooltip?: string | null;
    /** The state is still being reached. */
    blink?: boolean;
  }
): Element {
  let iconEl = svg(I(icon)).size(UI.iconXs).flex_none().text_color(color);
  if (icon === "spinner") iconEl = iconEl.spin(900);
  if (blink) iconEl = iconEl.loop("opacity", { from: 0.25, to: 1, period: 1100 });
  let el = h_flex().h(20).flex_none().gap(4).items_center().child(iconEl);
  if (id && tooltip) el = el.id(id).tooltip(tooltip);
  if (!label) return el;
  const text = div().text_size(UI.fsMeta).line_height(UI.metaLine).font_medium().text_color(labelColor).child(label);
  return el.child(raiseHangul(text, label));
}

/** A finished turn: a filled mark until the user has seen it, then a plain check. */
export function renderCompletion(
  c: ThemePalette,
  {
    id = null,
    unread,
    label = null,
    tooltip = null,
  }: { id?: string | null; unread: boolean; label?: string | null; tooltip?: string | null }
): Element {
  return renderThreadStatus(c, {
    id,
    icon: unread ? "circle-check-filled" : "check",
    color: unread ? c.done : c.dim,
    label,
    tooltip,
  });
}

/** What a thread's row says at its right end; see `resolveThreadStatus`. */
export type ThreadStatus =
  | { kind: "attention"; attention: keyof typeof ATTENTION_PILL; waited: string }
  | { kind: "woke" }
  | {
      kind: "mark";
      icon: string;
      color: "blocked" | "error" | "working" | "dim";
      label: string;
      tooltip: string | null;
      blink?: boolean;
    }
  | { kind: "done"; unread: boolean; label: string }
  | { kind: "age"; label: string };

/** How long ago a thread settled, or null when it is not settled or the time is unknown. */
export function settledAge(item: ResolvedSession, fmt: string, now: number): string | null {
  return item.settled && item.settledAt ? formatRelativeAge(item.settledAt, fmt, now) : null;
}

/**
 * The one state a thread's row shows, for every list of threads. In a list titled Snoozed or Settled
 * (`grouped`) the title says the shelf, so the row says whether the thread sleeps, and its time: when
 * it wakes or since when it is settled. `age` is that of its last activity.
 */
export function resolveThreadStatus(
  item: ResolvedSession,
  { now, age, grouped, fmt = "relative" }: { now: number; age: string; grouped: boolean; fmt?: string }
): ThreadStatus {
  const mark = (
    icon: string,
    color: "blocked" | "error" | "working" | "dim",
    label: string,
    tooltip: string | null = null,
    blink = false
  ): ThreadStatus => ({ kind: "mark", icon, color, label, tooltip, blink });
  const unloading = Boolean(item.session?.unloading);
  const shelf = item.snoozedActive
    ? { icon: ACTION_ICON.snooze, title: t("shelf.titleSnoozed") }
    : item.settled
      ? { icon: ACTION_ICON.settle, title: t("shelf.titleSettled") }
      : null;
  const wakes = item.snoozedActive && item.snoozedUntil ? formatWakeIn(item.snoozedUntil - now) : null;
  if (grouped && shelf) {
    const settled = wakes === null ? settledAge(item, fmt, now) : null;
    const state = unloading ? t("ctx.memUnloading") : item.isUnloaded ? t("badge.sleeping") : shelf.title;
    const active = settled !== null ? formatSinceAge(item.lastActivityAt, fmt, now) : "";
    return mark(
      item.isUnloaded || unloading ? ACTION_ICON.sleep : shelf.icon,
      "dim",
      wakes ?? settled ?? age,
      active ? `${state} · ${t("sidebar.lastActivity", { age: active })}` : state,
      unloading
    );
  }
  if (unloading) return mark(ACTION_ICON.sleep, "dim", t("ctx.memUnloading"), null, true);
  const badge = item.badge?.id;
  if (badge && Object.hasOwn(ATTENTION_PILL, badge)) {
    const waited = formatStatusAge(item.statusSince, now);
    return { kind: "attention", attention: badge as keyof typeof ATTENTION_PILL, waited };
  }
  if (!item.isOwnBlocked && item.children?.attention) {
    return mark("alert-circle", "blocked", t("sidebar.childWaitingBadge"));
  }
  if (item.children?.failed || item.recentFailedChildren?.length) {
    return mark("x", "error", t("sidebar.childFailedBadge"));
  }
  if (badge === "working") return mark("spinner", "working", workingLabel(item.workingSince, now));
  if (item.children?.working) {
    return mark("spinner", "working", t("sidebar.childWorkingBadge", { n: item.children.working }));
  }
  if (item.primaryAttention?.kind === "woke") return { kind: "woke" };
  // The shelf says more than the memory state: opening the thread leads to a decision about it.
  if (shelf) return mark(shelf.icon, "dim", wakes ?? shelf.title, item.isUnloaded ? t("badge.sleeping") : null);
  if (badge === "completed") return { kind: "done", unread: Boolean(item.unread), label: age || t("badge.shortDone") };
  if (item.isUnloaded) return mark(ACTION_ICON.sleep, "dim", t("badge.sleeping"));
  return { kind: "age", label: age };
}

/** `resolveThreadStatus` drawn in full, where nothing in it takes a click. */
export function renderThreadRowStatus(
  c: ThemePalette,
  item: ResolvedSession,
  opts: { now: number; age: string; grouped: boolean }
): Element {
  const id = `row-status-${item.tabId}`;
  const status = resolveThreadStatus(item, opts);
  switch (status.kind) {
    case "attention":
      return attentionPill(c, status.attention, { id, suffix: status.waited });
    case "woke":
      return zedPill(c, { label: t("badge.shortWoke"), icon: "bell", tone: "blocked", size: "xs" });
    case "mark":
      return renderThreadStatus(c, { ...status, id, color: c[status.color] });
    case "done":
      return renderCompletion(c, { id, unread: status.unread, label: status.label });
    default:
      return div().flex_none().text_size(UI.fsMeta).text_color(c.dim).child(status.label);
  }
}

/** How long a thread has been working, as every list says it. */
export function workingLabel(workingSince: number | null | undefined, now: number): string {
  return workingSince ? formatDurationCompact(Math.max(0, now - workingSince)) : t("badge.shortWork");
}

/** Estimated width of one line of text, within about 3% for Latin text; a full em for CJK. The host measures none. */
export function estimateTextW(text: string, size = UI.fsMeta): number {
  let em = 0;
  for (const chr of text) em += chr >= "\u1100" ? 1 : (NARROW_WIDTHS[chr] ?? 0.545);
  return em * size;
}

export function middleTruncate(str: unknown, maxLen = 24): string {
  const s = String(str || "");
  if (!s || maxLen < 5) return s;
  const chars = Array.from(s);
  if (chars.length <= maxLen) return s;
  const head = Math.floor((maxLen - 1) * 0.48);
  const tail = maxLen - 1 - head;
  return `${chars.slice(0, head).join("")}…${chars.slice(chars.length - tail).join("")}`;
}

export { SUPPORTED_LOCALES as I18N_LOCALES, MESSAGES as I18N_MESSAGES, normalizeLocale };

export function getLocalHostLabel(): string {
  const snap = getActiveFrameSnapshot();
  if (snap && "localHostLabel" in snap.core) return snap.core.localHostLabel;
  const res = (shared("keep.localHostLabel") as string | null) || t("common.thisComputer");
  if (snap) snap.core.localHostLabel = res;
  return res;
}

export function formatLocalMachineScope(): string {
  const host = shared("keep.localHostLabel") as string | null;
  return host ? t("daemon.localHostNamed", { host }) : t("daemon.localHostUnnamed");
}

export async function refreshLocalHostLabel(): Promise<string> {
  const cached = shared("keep.localHostLabel") as string | null;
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

export function syncAgentOrder(addresses: string[] | null | undefined): void {
  if (!Array.isArray(addresses)) return;
  const clean = addresses.filter((a) => typeof a === "string" && a.length > 0 && !isUnresolvedChildKey(a));
  const key = clean.join("\n");
  const g = globalThis as Record<string, any>;
  if (key === g.__keepLastAgentOrder) return;
  g.__keepLastAgentOrder = key;
  const ns = _herdrNs as Record<string, any>;
  if (typeof ns?.setAgentOrder === "function") {
    try {
      ns.setAgentOrder(clean);
    } catch {}
  }
}

export const DEFAULT_SNOOZE_PRESETS = [
  { id: "p-1h", kind: "after", minutes: 60 },
  { id: "p-4h", kind: "after", minutes: 180 },
  { id: "p-18", kind: "at", day: "today", time: "18:00" },
  { id: "p-tom", kind: "at", day: "tomorrow", time: "09:00" },
  { id: "p-mon", kind: "at", day: "monday", time: "09:00" },
];

export const OFF_WORKTREE_CLEANUP_DEFAULTS = {
  mode: "off",
  worktreeOnDelete: false,
  worktreeOnClose: false,
  worktreeOnMerge: false,
  worktreeSettledAfterDays: null,
  worktreeUnchanged: false,
  worktreeKeepWhen: "uncommitted-changes",
};

export const DEFAULT_WORKTREE_CLEANUP = {
  mode: "custom",
  worktreeOnDelete: true,
  worktreeOnClose: true,
  worktreeOnMerge: false,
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
  "uxCompactShelfRows",
  "uxQuietChrome",
  "showRepoFavicons",
  "openFileLinksInPanel",
  "confirmThreadUnpin",
  "confirmThreadArchive",
  "confirmThreadDelete",
  "confirmTerminalClose",
  "collapsedProjectKeys",
  "collapsedShelves",
  "lastMachineByProject",
  "worktreeModeByBinding",
  "lastAddProjectMachine",
  "addProjectOpenHome",
  "lastAgent",
  "rightPanelTab",
  "fileViewerSoftWrap",
  "subtabsPlacement",
  "fileOpenMode",
  "lastScratchMachine",
  "lastBrowsePathByMachine",
  "pinnedAgentsByMachine",
  "seenInstalledAgentsByMachine",
  "lastCustomSnooze",
  "language",
]);

export const DEFAULT_SESSION_HANDOFF: SessionHandoffSettings = {
  mode: "auto",
  sourceDisposition: "settle_unload",
  codeScope: "working_tree",
  crossAgentFallback: true,
  gitignoredPolicy: "prompt",
  gitignoredPatterns: [],
};

export const PROJECT_OVERRIDE_MAP_KEYS = [
  "projectCleanupOverrides",
  "projectGitAutoFetchOverrides",
  "projectHandoffOverrides",
] as const;
type ProjectOverrideMapKey = (typeof PROJECT_OVERRIDE_MAP_KEYS)[number];
type ProjectOverrideDeltas = Partial<Record<ProjectOverrideMapKey, Record<string, any>>>;

const SYNCED_SETTINGS_KEYS = new Set([
  "sidebarAutoSettleOnMerge",
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleKeepPullRequests",
  "snoozePresets",
  "snoozeWakePolicy",
  "childAwaitMode",
  "worktreeCleanup",
  ...PROJECT_OVERRIDE_MAP_KEYS,
  "gitAutoFetchMinutes",
  "sessionHandoff",
  "settledThreadCleanupAction",
  "unloadSettledWhenIdle",
  "unloadGraceSeconds",
  "unloadSnoozedWhenIdle",
  "autoResumeOnUnsettle",
  "projectOrder",
  "prPollSeconds",
  "workingHysteresisMs",
  "projectsBaseDir",
  "worktreeBaseDir",
  "scratchBaseDir",
]);

export const LOCAL_SCOPE_ID = "__local__";

export const FLEET_SYNCED_KEYS = [
  "sidebarAutoSettleOnMerge",
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleKeepPullRequests",
  "snoozePresets",
  "snoozeWakePolicy",
  "childAwaitMode",
  "worktreeCleanup",
  "gitAutoFetchMinutes",
  "sessionHandoff",
  "settledThreadCleanupAction",
  "unloadSettledWhenIdle",
  "unloadGraceSeconds",
  "unloadSnoozedWhenIdle",
  "autoResumeOnUnsettle",
  "prPollSeconds",
  "workingHysteresisMs",
  "projectsBaseDir",
  "worktreeBaseDir",
  "scratchBaseDir",
] as const;

const FLEET_SYNCED_KEY_SET = new Set<string>(FLEET_SYNCED_KEYS);

const SCOPE_OVERRIDE_COUNT_KEYS = [
  "sidebarAutoSettleOnMerge",
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleKeepPullRequests",
  "snoozePresets",
  "snoozeWakePolicy",
  "childAwaitMode",
  "unloadSettledWhenIdle",
  "unloadGraceSeconds",
  "unloadSnoozedWhenIdle",
  "autoResumeOnUnsettle",
  "worktreeCleanup.mode",
  "worktreeCleanup.worktreeOnDelete",
  "worktreeCleanup.worktreeOnClose",
  "worktreeCleanup.worktreeOnMerge",
  "worktreeCleanup.worktreeSettledAfterDays",
  "worktreeCleanup.worktreeUnchanged",
  "worktreeCleanup.worktreeKeepWhen",
  "settledThreadCleanupAction",
  "gitAutoFetchMinutes",
  "sessionHandoff",
  "prPollSeconds",
  "workingHysteresisMs",
  "projectsBaseDir",
  "worktreeBaseDir",
  "scratchBaseDir",
];

function pickKeys(src: Record<string, any> | null | undefined, keys: Iterable<string>): Record<string, any> {
  const out: Record<string, any> = {};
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
  ...PROJECT_OVERRIDE_MAP_KEYS,
  "gitAutoFetchMinutes",
  "sessionHandoff",
  "settledThreadCleanupAction",
  "unloadSettledWhenIdle",
  "unloadGraceSeconds",
  "unloadSnoozedWhenIdle",
  "autoResumeOnUnsettle",
  "sidebarAutoSettleOnMerge",
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleKeepPullRequests",
  "snoozeWakePolicy",
  "childAwaitMode",
];

export const MACHINE_OVERRIDE_KEYS = [...MACHINE_SCOPED_KEYS, "snoozePresets", "prPollSeconds", "workingHysteresisMs"];

const MACHINE_OVERRIDE_KEY_SET = new Set<string>(MACHINE_OVERRIDE_KEYS);

type ResolvedKeepSettings = KeepSettings &
  Required<Pick<KeepSettings, "gitAutoFetchMinutes" | "projectGitAutoFetchOverrides">>;

export const DEFAULT_SETTINGS: ResolvedKeepSettings = {
  sidebarWorkingShelfEnabled: true,
  boringSidebarEnabled: false,
  boringSidebarMultilineRows: false,
  sidebarProjectGroupingMode: "repository",
  sidebarProjectSortOrder: "updated_at",
  sidebarThreadSortOrder: "updated_at",
  timestampFormat: "relative",
  uxGroupAttention: false,
  uxHighlightNeedsYou: false,
  uxSelectionStyle: "surface",
  uxCompactRows: false,
  uxCompactShelfRows: true,
  uxQuietChrome: false,
  showRepoFavicons: true,
  openFileLinksInPanel: true,
  confirmThreadUnpin: false,
  confirmThreadArchive: false,
  confirmThreadDelete: true,
  confirmTerminalClose: true,
  sidebarAutoSettleOnMerge: true,
  sidebarAutoSettleAfterDays: 7,
  sidebarAutoSettleKeepPullRequests: false,
  snoozePresets: DEFAULT_SNOOZE_PRESETS,
  snoozeWakePolicy: "never" as SnoozeWakePolicy,
  childAwaitMode: "auto" as ChildAwaitMode,
  worktreeCleanup: DEFAULT_WORKTREE_CLEANUP,
  projectCleanupOverrides: {},
  gitAutoFetchMinutes: 15,
  projectGitAutoFetchOverrides: {},
  sessionHandoff: DEFAULT_SESSION_HANDOFF,
  projectHandoffOverrides: {},
  settledThreadCleanupAction: "delete_thread",
  unloadSettledWhenIdle: true,
  unloadGraceSeconds: 10,
  unloadSnoozedWhenIdle: false,
  autoResumeOnUnsettle: true,
  projectOrder: [],
  collapsedProjectKeys: [],
  collapsedShelves: { snoozed: true, settled: true },
  lastMachineByProject: {},
  worktreeModeByBinding: {},
  lastAddProjectMachine: null,
  addProjectOpenHome: true,
  lastAgent: null,
  rightPanelTab: "diff",
  fileViewerSoftWrap: true,
  subtabsPlacement: "auto",
  fileOpenMode: "full",
  lastScratchMachine: null,
  lastBrowsePathByMachine: {},
  pinnedAgentsByMachine: {},
  seenInstalledAgentsByMachine: {},
  lastCustomSnooze: "45m",
  prPollSeconds: 60,
  workingHysteresisMs: 2000,
  language: "system",
  projectsBaseDir: "",
  worktreeBaseDir: "",
  scratchBaseDir: "",
  machineSettings: {},
};

export function normalizeMachineKey(machine: string | null | undefined = null): string {
  const m = String(machine || "").trim();
  return !m || m === "local" ? "local" : m;
}

function cloneMachineSettingsMap(rawMap: Record<string, any> | null | undefined): Record<string, any> {
  const out: Record<string, any> = {};
  if (!rawMap || typeof rawMap !== "object") return out;
  for (const [k, v] of Object.entries(rawMap)) {
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    // `worktreeCleanup` overrides stay sparse: absent fields follow Fleet Common.
    const entry = { ...v };
    if (v.sessionHandoff && typeof v.sessionHandoff === "object") {
      entry.sessionHandoff = { ...DEFAULT_SESSION_HANDOFF, ...v.sessionHandoff };
    }
    out[k] = entry;
  }
  return out;
}

function cloneStringMap(rawMap: Record<string, any> | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return out;
  for (const [k, v] of Object.entries(rawMap)) {
    if (typeof v === "string" && v.trim()) out[k] = v.trim();
  }
  return out;
}

function mergeSettings(raw: unknown): ResolvedKeepSettings {
  const r = raw && typeof raw === "object" ? (raw as Record<string, any>) : null;
  const s: ResolvedKeepSettings = { ...DEFAULT_SETTINGS, ...(r || {}) };
  s.worktreeCleanup = { ...DEFAULT_WORKTREE_CLEANUP, ...(r?.worktreeCleanup || {}) };
  s.sessionHandoff = { ...DEFAULT_SESSION_HANDOFF, ...(r?.sessionHandoff || {}) };
  for (const key of PROJECT_OVERRIDE_MAP_KEYS) s[key] = { ...(r?.[key] || {}) };
  s.machineSettings = cloneMachineSettingsMap(r?.machineSettings);
  if (!Array.isArray(s.snoozePresets) || s.snoozePresets.length === 0) {
    s.snoozePresets = DEFAULT_SNOOZE_PRESETS.map((p) => ({ ...p }));
  }
  s.snoozeWakePolicy = r?.snoozeWakePolicy === "on_escalation" ? "on_escalation" : "never";
  s.childAwaitMode = r?.childAwaitMode === "manual" ? "manual" : "auto";
  if (!Array.isArray(s.projectOrder)) s.projectOrder = [];
  if (!Array.isArray(s.collapsedProjectKeys)) s.collapsedProjectKeys = [];
  const rawShelves = r?.collapsedShelves && typeof r.collapsedShelves === "object" ? r.collapsedShelves : {};
  const nextShelves: Record<string, boolean> = { snoozed: true, settled: true };
  for (const [k, v] of Object.entries(rawShelves)) {
    if (typeof v === "boolean") nextShelves[k] = v;
  }
  s.collapsedShelves = nextShelves;
  s.lastMachineByProject = cloneStringMap(r?.lastMachineByProject);
  const rawWtModes =
    r?.worktreeModeByBinding && typeof r.worktreeModeByBinding === "object" ? r.worktreeModeByBinding : {};
  const nextWtModes: Record<string, "local" | "worktree"> = {};
  for (const [k, v] of Object.entries(rawWtModes)) {
    if (v === "local" || v === "worktree") nextWtModes[k] = v;
  }
  s.worktreeModeByBinding = nextWtModes;
  s.lastAddProjectMachine =
    typeof r?.lastAddProjectMachine === "string" && r.lastAddProjectMachine.trim()
      ? r.lastAddProjectMachine.trim()
      : null;
  s.addProjectOpenHome = r?.addProjectOpenHome !== false;
  s.lastAgent = typeof r?.lastAgent === "string" && r.lastAgent.trim() ? r.lastAgent.trim() : null;
  s.rightPanelTab = r?.rightPanelTab === "files" || r?.rightPanelTab === "details" ? r.rightPanelTab : "diff";
  s.fileViewerSoftWrap = r?.fileViewerSoftWrap !== false;
  s.subtabsPlacement =
    r?.subtabsPlacement === "header" || r?.subtabsPlacement === "overlay" ? r.subtabsPlacement : "auto";
  s.fileOpenMode = r?.fileOpenMode === "split" ? "split" : "full";
  s.lastScratchMachine =
    typeof r?.lastScratchMachine === "string" && r.lastScratchMachine.trim() ? r.lastScratchMachine.trim() : null;
  s.lastBrowsePathByMachine = cloneStringMap(r?.lastBrowsePathByMachine);
  s.pinnedAgentsByMachine = cloneStringArrayMap(r?.pinnedAgentsByMachine, MAX_PINNED_AGENTS);
  s.seenInstalledAgentsByMachine = cloneStringArrayMap(r?.seenInstalledAgentsByMachine);
  s.lastCustomSnooze =
    typeof r?.lastCustomSnooze === "string" && r.lastCustomSnooze.trim() ? r.lastCustomSnooze.trim() : "45m";
  return s;
}

export function canonicalProjectOverrideKey(
  rawKey: string | null | undefined,
  machineHint: string | null = null
): string {
  const s = String(rawKey || "").trim();
  if (!s) return "";
  const sep = s.indexOf("::");
  if (sep >= 0) {
    const m = s.slice(0, sep).trim() || "local";
    const path = s.slice(sep + 2).trim();
    return `${m}::${canonicalComparePath(path, m === "local" ? null : m)}`;
  }
  const mk = normalizeMachineKey(machineHint);
  return `${mk}::${canonicalComparePath(s, mk === "local" ? null : mk)}`;
}

export function projectOverrideKeyForProject(projOrKey: ProjectMeta | string | null | undefined): string {
  if (!projOrKey) return "";
  if (typeof projOrKey === "object") {
    if (projOrKey.isScratch || !projOrKey.folder) return "";
    const mk = normalizeMachineKey(projOrKey.machine);
    return `${mk}::${canonicalComparePath(projOrKey.folder, mk === "local" ? null : mk)}`;
  }
  const s = String(projOrKey || "").trim();
  if (!s) return "";
  if (s.includes("::")) return canonicalProjectOverrideKey(s);
  const all = getAllProjects();
  const hit = all.find((p) => p.key === s || p.persistedKey === s);
  if (hit && !hit.isScratch && hit.folder) {
    return projectOverrideKeyForProject(hit);
  }
  return canonicalProjectOverrideKey(s);
}

function aliasProjectKeysInSettingsObj(
  obj: Record<string, any> | null | undefined,
  alias: string | null | undefined
): Record<string, any> | null | undefined {
  if (!obj || typeof obj !== "object" || !alias) return obj;
  const out: Record<string, any> = { ...obj };
  const prefix = `${alias}::`;
  if (Array.isArray(obj.projectOrder)) {
    out.projectOrder = obj.projectOrder.map((k: unknown) =>
      typeof k === "string" && k.startsWith("local::") ? `${prefix}${k.slice(7)}` : k
    );
  }
  for (const key of PROJECT_OVERRIDE_MAP_KEYS) {
    const map = obj[key];
    if (!map || typeof map !== "object") continue;
    const overrides: Record<string, any> = {};
    for (const [k, v] of Object.entries(map)) {
      const nk = k.startsWith("local::") ? `${prefix}${k.slice(7)}` : k;
      overrides[canonicalProjectOverrideKey(nk)] = v;
    }
    out[key] = overrides;
  }
  return out;
}

function wireProjectKeysInSettingsObj(
  obj: Record<string, any> | null | undefined,
  alias: string | null | undefined
): Record<string, any> | null | undefined {
  if (!obj || typeof obj !== "object") return obj;
  const out: Record<string, any> = { ...obj };
  const prefix = alias && alias !== "local" ? `${alias}::` : null;
  if (prefix && Array.isArray(obj.projectOrder)) {
    out.projectOrder = obj.projectOrder.map((k: unknown) =>
      typeof k === "string" && k.startsWith(prefix) ? `local::${k.slice(prefix.length)}` : k
    );
  }
  for (const key of PROJECT_OVERRIDE_MAP_KEYS) {
    const map = obj[key];
    if (map && typeof map === "object") out[key] = wireProjectOverrideMap(map, alias, prefix);
  }
  return out;
}

function wireProjectOverrideMap(
  map: Record<string, any>,
  alias: string | null | undefined,
  prefix: string | null
): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(map)) {
    const ck = canonicalProjectOverrideKey(k, alias);
    const wk = prefix && ck.startsWith(prefix) ? `local::${ck.slice(prefix.length)}` : ck;
    out[wk] = v;
  }
  return out;
}

function remoteMachineIsolatedDefaults(): Partial<KeepSettings> {
  const defaults: Partial<KeepSettings> = {
    ...pickKeys(DEFAULT_SETTINGS, MACHINE_SCOPED_KEYS),
    prPollSeconds: DEFAULT_SETTINGS.prPollSeconds,
    workingHysteresisMs: DEFAULT_SETTINGS.workingHysteresisMs,
    snoozePresets: DEFAULT_SETTINGS.snoozePresets,
    worktreeCleanup: { ...DEFAULT_WORKTREE_CLEANUP },
    projectsBaseDir: "",
    worktreeBaseDir: "",
    scratchBaseDir: "",
  };
  for (const key of PROJECT_OVERRIDE_MAP_KEYS) defaults[key] = {};
  return defaults;
}

/**
 * A machine's value for a Fleet key: its override, else `inherited`. Daemons keep only overrides
 * that differ from the inherited value, and `worktreeCleanup` overrides hold only differing fields.
 */
function layerMachineOverride(
  key: string,
  inherited: unknown,
  ov: Record<string, unknown> | null | undefined
): unknown {
  if (key === "worktreeCleanup") {
    const base = inherited && typeof inherited === "object" ? inherited : {};
    const fields = ov?.worktreeCleanup && typeof ov.worktreeCleanup === "object" ? ov.worktreeCleanup : {};
    return { ...DEFAULT_WORKTREE_CLEANUP, ...base, ...fields };
  }
  return ov?.[key] !== undefined ? ov[key] : inherited;
}

function getConfirmedFleetValues(): Record<string, any> {
  return pickKeys(shared("keep.fleetSettings") as Record<string, any> | null, FLEET_SYNCED_KEY_SET);
}

function getExplicitFleetValues(): Record<string, any> {
  const fleet = getConfirmedFleetValues();
  for (const entry of readRpcOutbox()) {
    if (outboxMachine(entry) !== null || entry.params?.scope !== "fleet") continue;
    if (entry.method === "settings.update") {
      for (const [key, value] of Object.entries(entry.params.patch || {})) {
        if (value !== undefined && FLEET_SYNCED_KEY_SET.has(key)) fleet[key] = value;
      }
    } else if (entry.method === "settings.reset_machine") {
      const keys: string[] = entry.params.key ? [entry.params.key] : [...FLEET_SYNCED_KEYS];
      for (const key of keys) delete fleet[key];
    }
  }
  return fleet;
}

function getLocalMachineOverrides(): Record<string, any> {
  const ov = pickKeys(shared("keep.localSettingsOverrides") as Record<string, any> | null, SYNCED_SETTINGS_KEYS);
  for (const entry of readRpcOutbox()) {
    if (outboxMachine(entry) !== null || entry.params?.scope === "fleet") continue;
    if (entry.method === "settings.update") {
      for (const [key, value] of Object.entries(entry.params.patch || {})) {
        if (value !== undefined && SYNCED_SETTINGS_KEYS.has(key)) ov[key] = value;
      }
    } else if (entry.method === "settings.reset_machine") {
      const keys: string[] = entry.params.key
        ? [entry.params.key]
        : entry.params?.scope === "machine"
          ? MACHINE_OVERRIDE_KEYS
          : MACHINE_SCOPED_KEYS;
      for (const key of keys) delete ov[key];
    }
  }
  return ov;
}

export function getFleetSettings(): ResolvedKeepSettings {
  const s = mergeSettings(shared("keep.settings"));
  const fleet = getExplicitFleetValues();
  const base: ResolvedKeepSettings = mergeSettings(null);
  for (const key of LOCAL_ONLY_PREF_KEYS) base[key] = s[key];
  for (const key of FLEET_SYNCED_KEYS) {
    if (fleet[key] !== undefined) {
      base[key] = key === "worktreeCleanup" ? { ...DEFAULT_WORKTREE_CLEANUP, ...fleet[key] } : fleet[key];
    }
  }
  return mergeSettings(base);
}

export function getMachineSettings(
  machine: string | null | undefined = null,
  rawSettings: KeepSettings | null = null
): ResolvedKeepSettings {
  const mk = normalizeMachineKey(machine);
  // Already-resolved settings carry no raw layers to re-merge; read the published resolution.
  const raw = rawSettings && _resolvedSettingsMachine.has(rawSettings) ? null : rawSettings;
  const snap = !raw ? getActiveFrameSnapshot() : null;
  if (snap) {
    const cache = snap.core.machineSettings as Map<string, ResolvedKeepSettings> | undefined;
    const hit = cache?.get(mk);
    if (hit) return hit;
  }
  let result: ResolvedKeepSettings;
  if (raw) {
    result = computeMachineSettings(mk, raw, mergeSettings(raw));
  } else {
    const memo = resolvedSettingsMemo();
    const hit = mk === "local" ? memo.local : memo.machines.get(mk);
    if (hit) {
      result = hit;
    } else {
      result = brandResolvedSettings(computeMachineSettings(mk, null, memo.local), mk);
      memo.machines.set(mk, result);
    }
  }
  if (snap) {
    let cache = snap.core.machineSettings as Map<string, ResolvedKeepSettings> | undefined;
    if (!cache) {
      cache = new Map();
      snap.core.machineSettings = cache;
    }
    cache.set(mk, result);
  }
  return result;
}

function computeMachineSettings(
  mk: string,
  rawSettings: KeepSettings | null,
  s: ResolvedKeepSettings
): ResolvedKeepSettings {
  let result: ResolvedKeepSettings;
  if (mk === "local") {
    result = s;
  } else {
    const peerEff = !rawSettings ? (shared("keep.remoteMachineEffective") as Record<string, any> | null)?.[mk] : null;
    const peerIsV2 = !rawSettings && Boolean((shared("keep.remoteV2Peers") as Record<string, boolean> | null)?.[mk]);
    const ov = s.machineSettings?.[mk];
    const explicitFleet = !rawSettings ? getExplicitFleetValues() : {};
    const defaults = remoteMachineIsolatedDefaults();
    const baseRemote: ResolvedKeepSettings = {
      ...s,
      ...defaults,
      ...(peerEff && typeof peerEff === "object" ? pickKeys(peerEff, MACHINE_OVERRIDE_KEYS) : {}),
    };
    if (peerEff?.worktreeCleanup && typeof peerEff.worktreeCleanup === "object") {
      baseRemote.worktreeCleanup = { ...DEFAULT_WORKTREE_CLEANUP, ...peerEff.worktreeCleanup };
    }
    for (const key of PROJECT_OVERRIDE_MAP_KEYS) {
      const map = peerEff?.[key];
      if (map && typeof map === "object") baseRemote[key] = { ...map };
    }
    if (peerEff) {
      const confirmed = (shared("keep.settings") as KeepSettings | null)?.machineSettings?.[mk];
      for (const key of MACHINE_OVERRIDE_KEYS) {
        if (confirmed?.[key] !== undefined && ov?.[key] === undefined) baseRemote[key] = defaults[key];
      }
    }
    const optimisticFleetResetKeys = new Set<string>();
    if (!rawSettings) {
      for (const entry of readRpcOutbox()) {
        if (
          outboxMachine(entry) !== null ||
          entry.params?.scope !== "fleet" ||
          entry.method !== "settings.reset_machine"
        ) {
          continue;
        }
        const keys: string[] = entry.params.key ? [entry.params.key] : [...FLEET_SYNCED_KEYS];
        for (const k of keys) optimisticFleetResetKeys.add(k);
      }
    }
    // Apply Fleet Common values for keys not overridden by this peer machine. A sparse
    // `worktreeCleanup` override layers over the Fleet rule below, so the rule is always the base.
    for (const key of FLEET_SYNCED_KEYS) {
      if (!MACHINE_OVERRIDE_KEY_SET.has(key)) continue;
      if (ov?.[key] === undefined || key === "worktreeCleanup") {
        if (explicitFleet[key] !== undefined) {
          baseRemote[key] =
            key === "worktreeCleanup" ? { ...DEFAULT_WORKTREE_CLEANUP, ...explicitFleet[key] } : explicitFleet[key];
        } else if (peerIsV2 || optimisticFleetResetKeys.has(key)) {
          baseRemote[key] = defaults[key];
        }
      }
    }
    if (!ov || typeof ov !== "object") {
      result = baseRemote;
    } else {
      const merged: ResolvedKeepSettings = { ...baseRemote, ...pickKeys(ov, MACHINE_OVERRIDE_KEYS) };
      if (ov.worktreeCleanup && typeof ov.worktreeCleanup === "object") {
        merged.worktreeCleanup = { ...baseRemote.worktreeCleanup, ...ov.worktreeCleanup };
      }
      for (const key of PROJECT_OVERRIDE_MAP_KEYS) {
        const map = ov[key];
        if (map && typeof map === "object") merged[key] = { ...map };
      }
      result = merged;
    }
  }
  return result;
}

export function hasMachineOverride(
  machine: string | null | undefined = null,
  key: string | null = null,
  rawSettings: KeepSettings | null = null
): boolean {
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

export function getSettings(): ResolvedKeepSettings {
  const snap = getActiveFrameSnapshot();
  if (snap && "settings" in snap.core) return snap.core.settings;
  const settings = resolvedSettingsMemo().local;
  if (snap) snap.core.settings = settings;
  return settings;
}

function computeLocalSettings(): ResolvedKeepSettings {
  const settings = mergeSettings(shared("keep.settings"));
  const fleet = getExplicitFleetValues();
  const localOv = getLocalMachineOverrides();
  // Fleet values reach local keys through the local overrides layered on top of them.
  for (const key of FLEET_SYNCED_KEYS) {
    if (fleet[key] !== undefined) settings[key] = layerMachineOverride(key, fleet[key], localOv);
  }
  // The outbox is the optimistic layer; removing an intent reveals the confirmed settings below it.
  for (const entry of readRpcOutbox()) {
    if (entry.method !== "settings.update" && entry.method !== "settings.reset_machine") continue;
    const machine = outboxMachine(entry);
    if (machine === undefined) continue;
    const isFleetScope = !machine && entry.params?.scope === "fleet";
    if (entry.method === "settings.update") {
      const mk = normalizeMachineKey(machine);
      const patch = entry.params.patch;
      const deltas = entry.projectOverrideDeltas;
      const values =
        machine && (patch?.projectOrder || PROJECT_OVERRIDE_MAP_KEYS.some((key) => patch?.[key]))
          ? aliasProjectKeysInSettingsObj(patch, mk)
          : patch;
      if (machine && !settings.machineSettings[mk]) settings.machineSettings[mk] = {};
      const target = machine ? settings.machineSettings[mk] : settings;
      const peer =
        machine && deltas ? (shared("keep.remoteMachineEffective") as Record<string, any> | null)?.[mk] : null;
      // Apply only the edited projects to the current base, not the captured preview.
      for (const key of PROJECT_OVERRIDE_MAP_KEYS) {
        const delta = deltas?.[key];
        if (delta) target[key] = mergeProjectOverrideMap(key, target[key] ?? peer?.[key], delta, mk);
      }
      for (const [key, value] of Object.entries(values || {})) {
        if (
          value !== undefined &&
          (!deltas || !Object.hasOwn(deltas, key)) &&
          (machine ? MACHINE_OVERRIDE_KEY_SET.has(key) : SYNCED_SETTINGS_KEYS.has(key))
        ) {
          target[key] = isFleetScope ? layerMachineOverride(key, value, localOv) : value;
        }
      }
    } else {
      const keys: string[] = entry.params.key
        ? [entry.params.key]
        : !machine && isFleetScope
          ? [...FLEET_SYNCED_KEYS]
          : entry.params?.scope === "machine"
            ? MACHINE_OVERRIDE_KEYS
            : MACHINE_SCOPED_KEYS;
      if (machine) {
        const mk = normalizeMachineKey(machine);
        const overrides = settings.machineSettings[mk];
        if (!overrides) continue;
        for (const key of keys) delete overrides[key];
        if (!Object.keys(overrides).length) delete settings.machineSettings[mk];
      } else if (isFleetScope) {
        for (const key of keys) {
          if (FLEET_SYNCED_KEY_SET.has(key)) {
            settings[key] = layerMachineOverride(key, cloneMachineSettingDefault(key), localOv);
          }
        }
      } else {
        for (const key of keys) {
          if (SYNCED_SETTINGS_KEYS.has(key)) {
            settings[key] = fleet[key] !== undefined ? fleet[key] : cloneMachineSettingDefault(key);
          }
        }
      }
    }
  }
  return settings;
}

export function settingsFilePath(): string {
  return `${appHome()}/keep-settings.json`;
}

export function localPrefsFilePath(): string {
  return `${appHome()}/keep-local-prefs.json`;
}

export function herdrSettingsPath(): string {
  return `${appHome()}/settings.json`;
}

export function getHerdrAppearance(): "dark" | "light" | "system" {
  const cached = shared("keep.appearance");
  if (cached === "dark" || cached === "light" || cached === "system") return cached;
  const hs = typeof hostSettings === "function" ? (hostSettings() as Record<string, any> | null) : null;
  if (hs && (hs.appearance === "dark" || hs.appearance === "light")) return hs.appearance;
  return "system";
}

export async function readHerdrAppearance(): Promise<"dark" | "light" | "system"> {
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

export async function detectSystemLocale(): Promise<string> {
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
    const r = await exec(
      "powershell",
      ["-NoProfile", "-Command", "[System.Globalization.CultureInfo]::CurrentUICulture.Name"],
      { timeout: 3000 }
    ).catch(() => null);
    if (r?.code === 0 && r.stdout) raw = r.stdout.trim();
  }
  if (!raw) {
    const rPosix = await exec("sh", ["-c", 'printf %s "${LC_ALL:-${LC_MESSAGES:-${LANGUAGE:-${LANG:-}}}}"'], {
      timeout: 3000,
    }).catch(() => null);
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

let _appearanceSaveChain: Promise<void> = Promise.resolve();

export async function setHerdrAppearance(mode: string): Promise<"dark" | "light" | "system"> {
  const normalized = mode === "dark" || mode === "light" ? mode : "system";
  setShared("keep.appearance", normalized);
  // One write at a time, or quick changes (undo, redo) could leave an older one on disk.
  _appearanceSaveChain = _appearanceSaveChain.then(async () => {
    const path = herdrSettingsPath();
    try {
      const cur = await readTextFile(path);
      const parsed = cur ? JSON.parse(cur) : {};
      if (normalized === "system") delete parsed.appearance;
      else parsed.appearance = normalized;
      await writeTextFile(path, `${JSON.stringify(parsed, null, 2)}\n`, cur ?? null);
    } catch {}
  });
  await _appearanceSaveChain;
  return normalized;
}

let _localPrefsSaveChain: Promise<void> = Promise.resolve();

function saveLocalPrefsToDisk(_next?: KeepSettings): Promise<void> {
  _localPrefsSaveChain = _localPrefsSaveChain
    .catch(() => {})
    .then(async () => {
      const path = localPrefsFilePath();
      const localOnly = pickKeys(getSettings(), LOCAL_ONLY_PREF_KEYS);
      const payload = `${JSON.stringify(localOnly, null, 2)}\n`;
      try {
        const cur = await readTextFile(path).catch(() => null);
        await writeTextFile(path, payload, cur ?? null);
      } catch {
        try {
          const curRetry = await readTextFile(path).catch(() => null);
          const freshLocal = pickKeys(getSettings(), LOCAL_ONLY_PREF_KEYS);
          const freshPayload = `${JSON.stringify(freshLocal, null, 2)}\n`;
          await writeTextFile(path, freshPayload, curRetry ?? null).catch(async () => {
            await fs.writeFile(path, freshPayload);
          });
        } catch {}
      }
    });
  return _localPrefsSaveChain;
}

export async function loadSettingsFromDisk(): Promise<KeepSettings> {
  if (typeof checking === "function" && checking()) return getSettings();
  await readHerdrAppearance();
  await detectSystemLocale();

  let localPrefs: Record<string, any> | null = null;
  try {
    const rawLocal = await readTextFile(localPrefsFilePath());
    if (rawLocal) localPrefs = JSON.parse(rawLocal);
  } catch {}

  let syncedSeed = shared("keep.syncedSettings") as Record<string, any> | null;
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
  if (merged.lastAgent || merged.rightPanelTab) {
    const curUi = getUi();
    const uiPatch: Partial<KeepUiState> = {};
    if (!curUi.lastAgent && merged.lastAgent) uiPatch.lastAgent = merged.lastAgent;
    if (merged.rightPanelTab && curUi.rightPanelTab !== merged.rightPanelTab) {
      uiPatch.rightPanelTab = merged.rightPanelTab;
    }
    if (Object.keys(uiPatch).length > 0) setUi(uiPatch);
  }
  if (!localPrefs) {
    await saveLocalPrefsToDisk(merged);
  }
  return merged;
}

/**
 * A project cleanup edit that changes only some fields of a custom rule (the toggles shown in
 * Custom mode). The merge applies `$fields` to the custom rule it lands on. When the rule is not
 * Custom there (the edit that made it Custom was not sent), the field edit does nothing, so it
 * never carries an unsent mode change or a failed sibling field.
 */
export function projectCleanupFieldPatch(fields: Record<string, any>): Record<string, any> {
  return { $fields: { ...fields } };
}

function mergeProjectOverrideMap(
  key: ProjectOverrideMapKey,
  curMap: Record<string, any> | null | undefined,
  patchMap: Record<string, any> | null | undefined,
  machineHint = "local"
): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(curMap || {})) {
    if (!v || typeof v !== "object") continue;
    const ck = canonicalProjectOverrideKey(k, machineHint);
    if (ck && !(v.mode === "inherit" && Object.keys(v).length <= 1)) {
      out[ck] = { ...v };
    }
  }
  for (const [k, v] of Object.entries(patchMap || {})) {
    const ck = canonicalProjectOverrideKey(k, machineHint);
    if (!ck) continue;
    if (!v || typeof v !== "object" || (v.mode === "inherit" && Object.keys(v).length <= 1)) {
      delete out[ck];
    } else if (key === "projectCleanupOverrides" && v.$fields && typeof v.$fields === "object") {
      const prev = out[ck];
      if (prev?.mode === "custom") out[ck] = { ...prev, ...v.$fields, mode: "custom" };
    } else {
      out[ck] = { ...v };
    }
  }
  return out;
}

function captureProjectOverrideDeltas(patch: Partial<KeepSettings>): ProjectOverrideDeltas | undefined {
  let deltas: ProjectOverrideDeltas | undefined;
  for (const key of PROJECT_OVERRIDE_MAP_KEYS) {
    if (patch[key]) {
      deltas ??= {};
      deltas[key] = { ...patch[key] };
    }
  }
  return deltas;
}

export function updateSettings(patch: Partial<KeepSettings>): KeepSettings {
  const cur = getSettings();
  const projectOverrideDeltas = captureProjectOverrideDeltas(patch);
  const preview: KeepSettings = {
    ...cur,
    ...patch,
    worktreeCleanup: patch.worktreeCleanup ? { ...cur.worktreeCleanup, ...patch.worktreeCleanup } : cur.worktreeCleanup,
    machineSettings: patch.machineSettings !== undefined ? patch.machineSettings : cur.machineSettings,
  };
  for (const key of PROJECT_OVERRIDE_MAP_KEYS) {
    const delta = projectOverrideDeltas?.[key];
    preview[key] = delta ? mergeProjectOverrideMap(key, cur[key], delta) : cur[key];
  }
  const next = mergeSettings(preview);

  const localPatch: Record<string, any> = {};
  const syncedPatch: Record<string, any> = {};
  for (const [k, v] of Object.entries(patch || {})) {
    if (v === undefined) continue;
    if (SYNCED_SETTINGS_KEYS.has(k)) {
      syncedPatch[k] = k === "worktreeCleanup" || PROJECT_OVERRIDE_MAP_KEYS.some((key) => key === k) ? next[k] : v;
    } else {
      localPatch[k] = next[k];
    }
  }

  if (Object.keys(localPatch).length > 0) {
    setShared("keep.settings", { ...mergeSettings(shared("keep.settings")), ...localPatch });
    saveLocalPrefsToDisk(next);
  }
  if (Object.keys(syncedPatch).length > 0) {
    enqueueDaemonMutation({
      method: "settings.update",
      params: { patch: syncedPatch },
      projectOverrideDeltas,
    });
    return getSettings();
  }
  return next;
}

export function resetSettingKey(key: string): KeepSettings {
  if (key === "snoozePresets") return updateSettings({ snoozePresets: DEFAULT_SNOOZE_PRESETS.map((p) => ({ ...p })) });
  return updateSettings({ [key]: cloneMachineSettingDefault(key) });
}

export function updateMachineSettings(
  machine: string | null | undefined = null,
  patch: Partial<KeepSettings> = {}
): KeepSettings {
  const mk = normalizeMachineKey(machine);
  if (mk === "local") {
    const ms = { ...mergeSettings(shared("keep.settings")).machineSettings };
    delete ms.local;
    return updateSettings({ ...patch, machineSettings: ms });
  }
  const cur = getSettings();
  const prevEff = getMachineSettings(mk);
  const prevOv = cur.machineSettings?.[mk] || {};
  const projectOverrideDeltas = captureProjectOverrideDeltas(patch);
  const wireSource: Partial<KeepSettings> = { ...patch };
  if (patch.worktreeCleanup) {
    wireSource.worktreeCleanup = { ...prevEff.worktreeCleanup, ...patch.worktreeCleanup };
  }
  for (const key of PROJECT_OVERRIDE_MAP_KEYS) {
    const delta = projectOverrideDeltas?.[key];
    if (delta) wireSource[key] = mergeProjectOverrideMap(key, prevOv[key] || prevEff[key], delta, mk);
  }
  const wirePatch = wireProjectKeysInSettingsObj(wireSource, mk);
  enqueueDaemonMutation({
    method: "settings.update",
    params: { ...toRpcTargetParams(mk), patch: wirePatch },
    projectOverrideDeltas,
  });
  return getSettings();
}

function cloneMachineSettingDefault(key: string): unknown {
  if (key === "worktreeCleanup") return { ...DEFAULT_WORKTREE_CLEANUP };
  if (PROJECT_OVERRIDE_MAP_KEYS.some((mapKey) => mapKey === key)) return {};
  if (key === "projectOrder") return [];
  return DEFAULT_SETTINGS[key];
}

export function resetMachineSettings(
  machine: string | null | undefined = null,
  key: string | null = null
): KeepSettings {
  const mk = normalizeMachineKey(machine);
  if (mk === "local") {
    const patch: Record<string, any> = {};
    if (key) {
      patch[key] = cloneMachineSettingDefault(key);
    } else {
      for (const k of MACHINE_SCOPED_KEYS) {
        patch[k] = cloneMachineSettingDefault(k);
      }
    }
    const next = updateSettings(patch);
    enqueueDaemonMutation({
      method: "settings.reset_machine",
      params: { key },
    });
    return next;
  }
  enqueueDaemonMutation({
    method: "settings.reset_machine",
    params: { ...toRpcTargetParams(mk), key },
  });
  return getSettings();
}

export function updateFleetSettings(patch: Partial<KeepSettings> = {}): KeepSettings {
  const cur = getFleetSettings();
  const fleetPatch: Record<string, any> = {};
  for (const [k, v] of Object.entries(patch || {})) {
    if (v === undefined || !FLEET_SYNCED_KEY_SET.has(k)) continue;
    fleetPatch[k] = k === "worktreeCleanup" ? { ...cur.worktreeCleanup, ...(v as Record<string, any>) } : v;
  }
  if (Object.keys(fleetPatch).length > 0) {
    enqueueDaemonMutation({
      method: "settings.update",
      params: { patch: fleetPatch, scope: "fleet" },
    });
  }
  return getFleetSettings();
}

export function resetFleetSettingKey(key: string | null = null): KeepSettings {
  if (key && key.startsWith("worktreeCleanup.")) {
    const sub = key.slice("worktreeCleanup.".length);
    return updateFleetSettings({
      worktreeCleanup: {
        ...getFleetSettings().worktreeCleanup,
        [sub]: (DEFAULT_WORKTREE_CLEANUP as Record<string, any>)[sub],
      },
    });
  }
  enqueueDaemonMutation({
    method: "settings.reset_machine",
    params: { key, scope: "fleet" },
  });
  return getFleetSettings();
}

export function getScopeOverrides(scope: string | null | undefined = null): Record<string, any> {
  if (!scope) return {};
  if (scope === LOCAL_SCOPE_ID) return getLocalMachineOverrides();
  const mk = normalizeMachineKey(scope);
  return getSettings().machineSettings?.[mk] || {};
}

export function getScopeSettings(scope: string | null | undefined = null): ResolvedKeepSettings {
  if (!scope) return getFleetSettings();
  if (scope === LOCAL_SCOPE_ID) return getMachineSettings(null);
  return getMachineSettings(scope);
}

function hasOverrideInMap(
  ov: Record<string, any> | null | undefined,
  fleetWc: Record<string, any> | null,
  key: string | null = null
): boolean {
  if (!ov || typeof ov !== "object") return false;
  if (!key) {
    return (
      SCOPE_OVERRIDE_COUNT_KEYS.some((k) => hasOverrideInMap(ov, fleetWc, k)) ||
      PROJECT_OVERRIDE_MAP_KEYS.some((k) => ov[k] && typeof ov[k] === "object" && Object.keys(ov[k]).length > 0) ||
      Object.keys(ov).some((k) => MACHINE_OVERRIDE_KEY_SET.has(k) && ov[k] !== undefined)
    );
  }
  if (key.startsWith("worktreeCleanup.")) {
    const sub = key.slice("worktreeCleanup.".length);
    const wcOv = ov.worktreeCleanup;
    if (!wcOv || typeof wcOv !== "object" || wcOv[sub] === undefined) return false;
    const baseWc = fleetWc || getFleetSettings().worktreeCleanup || DEFAULT_WORKTREE_CLEANUP;
    return !sameSettingValue(wcOv[sub], baseWc[sub]);
  }
  if (key === "worktreeCleanup") {
    const wcOv = ov.worktreeCleanup;
    if (!wcOv || typeof wcOv !== "object") return false;
    return Object.keys(wcOv).some((sub) => hasOverrideInMap(ov, fleetWc, `worktreeCleanup.${sub}`));
  }
  return ov[key] !== undefined;
}

export function hasScopeOverride(scope: string | null | undefined = null, key: string | null = null): boolean {
  if (!scope) return false;
  const ov = getScopeOverrides(scope);
  if (!ov || typeof ov !== "object") return false;
  const needsFleet = !key || key.startsWith("worktreeCleanup.");
  const fleetWc = needsFleet ? getFleetSettings().worktreeCleanup || DEFAULT_WORKTREE_CLEANUP : null;
  return hasOverrideInMap(ov, fleetWc, key);
}

export function countScopeOverrides(
  scope: string | null | undefined,
  keys: readonly string[] = SCOPE_OVERRIDE_COUNT_KEYS
): number {
  if (!scope) return 0;
  const ov = getScopeOverrides(scope);
  if (!ov || typeof ov !== "object") return 0;
  const needsFleet = keys.some((k) => k.startsWith("worktreeCleanup."));
  const fleetWc = needsFleet ? getFleetSettings().worktreeCleanup || DEFAULT_WORKTREE_CLEANUP : null;
  let count = 0;
  for (const key of keys) {
    if (hasOverrideInMap(ov, fleetWc, key)) count += 1;
  }
  if (keys === SCOPE_OVERRIDE_COUNT_KEYS) {
    for (const mapKey of PROJECT_OVERRIDE_MAP_KEYS) {
      const mapVal = ov[mapKey];
      if (mapVal && typeof mapVal === "object" && Object.keys(mapVal).length > 0) {
        count += 1;
      }
    }
  }
  return count;
}

/** Other machines a setting can apply to: the known ones, and any that still has settings of its own. */
function remoteScopeNames(): string[] {
  const names = [...getMachineOptions().map((m) => m?.name), ...Object.keys(getSettings().machineSettings || {})];
  const seen = new Set(names.map((name) => String(name || "").trim()));
  for (const skip of ["", LOCAL_SCOPE_ID, "local"]) seen.delete(skip);
  return [...seen];
}

export function getKeyScopeOverridesMap(
  keys: readonly string[]
): Record<string, Array<{ scope: string; machineName: string | null; label: string; value: any }>> {
  const result: Record<string, Array<{ scope: string; machineName: string | null; label: string; value: any }>> = {};
  for (const k of keys) result[k] = [];
  if (keys.length === 0) return result;
  const needsFleet = keys.some((k) => k.startsWith("worktreeCleanup."));
  const fleetWc = needsFleet ? getFleetSettings().worktreeCleanup || DEFAULT_WORKTREE_CLEANUP : null;
  const localOv = getLocalMachineOverrides();
  const fullSettings = getSettings();
  const machineSettingsMap = fullSettings.machineSettings || {};
  const remoteScopes = remoteScopeNames().map((scope) => ({
    scope,
    mk: normalizeMachineKey(scope),
    label: `@${scope}`,
  }));
  const cachedRemoteSettings = new Map<string, ResolvedKeepSettings>();
  const readVal = (s: ResolvedKeepSettings, key: string): any => {
    if (key.startsWith("worktreeCleanup.")) {
      const sub = key.slice("worktreeCleanup.".length);
      return (s.worktreeCleanup || DEFAULT_WORKTREE_CLEANUP)[sub];
    }
    return s[key];
  };
  for (const key of keys) {
    const out = result[key];
    if (hasOverrideInMap(localOv, fleetWc, key)) {
      out.push({
        scope: LOCAL_SCOPE_ID,
        machineName: null,
        label: formatLocalMachineScope(),
        value: readVal(fullSettings, key),
      });
    }
    for (const r of remoteScopes) {
      if (hasOverrideInMap(machineSettingsMap[r.mk], fleetWc, key)) {
        let rs = cachedRemoteSettings.get(r.scope);
        if (!rs) {
          rs = getMachineSettings(r.scope);
          cachedRemoteSettings.set(r.scope, rs);
        }
        out.push({
          scope: r.scope,
          machineName: r.scope,
          label: r.label,
          value: readVal(rs, key),
        });
      }
    }
  }
  return result;
}

export function getKeyScopeOverrides(
  key: string
): Array<{ scope: string; machineName: string | null; label: string; value: any }> {
  return getKeyScopeOverridesMap([key])[key] || [];
}

export function updateScopeSettings(scope: string | null | undefined, patch: Partial<KeepSettings> = {}): KeepSettings {
  if (!scope) return updateFleetSettings(patch);
  if (scope === LOCAL_SCOPE_ID) {
    const cur = getMachineSettings(null);
    const localPatch: Record<string, any> = { ...patch };
    if (patch.worktreeCleanup) {
      localPatch.worktreeCleanup = { ...cur.worktreeCleanup, ...patch.worktreeCleanup };
    }
    return updateSettings(localPatch);
  }
  return updateMachineSettings(scope, patch);
}

export function resetScopeSettings(scope: string | null | undefined, key: string | null = null): KeepSettings {
  if (!scope) return resetFleetSettingKey(key);
  if (key && key.startsWith("worktreeCleanup.")) {
    if (!hasScopeOverride(scope, key)) return getScopeSettings(scope);
    const sub = key.slice("worktreeCleanup.".length);
    const fleetWc = getFleetSettings().worktreeCleanup || DEFAULT_WORKTREE_CLEANUP;
    // The daemon drops an override field once it equals Fleet Common.
    return updateScopeSettings(scope, { worktreeCleanup: { [sub]: fleetWc[sub] } });
  }
  if (scope === LOCAL_SCOPE_ID) {
    enqueueDaemonMutation({
      method: "settings.reset_machine",
      params: { key, ...(key ? {} : { scope: "machine" }) },
    });
    return getSettings();
  }
  if (!key) {
    enqueueDaemonMutation({
      method: "settings.reset_machine",
      params: { ...toRpcTargetParams(normalizeMachineKey(scope)), key: null, scope: "machine" },
    });
    return getSettings();
  }
  return resetMachineSettings(scope, key);
}

// =========================================================================
// Schema-Versioned herdr-keepd WebSocket SDK Integration & State Sync
// =========================================================================

let _daemonClient: KeepClient | null = null;
let _daemonSyncOwner = false;
let _headerMountedLocal = false;
let _syncUnsubStatus: (() => void) | null = null;
let _syncUnsubEvent: (() => void) | null = null;
let _daemonSnapshotPromise: Promise<void> | null = null;
let _lastSyncedLocalCoreId: string | null = null;
let _lastHandledReconnectTs = 0;
let _cancelToastTimer: (() => void) | null = null;
let _toastScheduledId: string | null = null;
let _cancelOutboxReconcile: (() => void) | null = null;
let _cancelTransientIdleTimer: (() => void) | null = null;
let _syncBuffering = false;
let _bufferedSyncEvents: KeepRpcEvent[] = [];
let _pendingForceFullResync = false;
let _cancelSyncRetry: (() => void) | null = null;
let _syncRetries = 0;
const SYNC_RETRY_DELAYS_MS = [1000, 5000, 30000];
let _liveCoalesceCancel: (() => void) | null = null;
let _liveCoalesceWindowUntil = 0;
let _livePendingEvents: KeepRpcEvent[] = [];
let _livePendingCx: KeepCx | Record<string, any> | null = null;
let _stateBatchDepth = 0;
let _stateBatchDraft: KeepDomainState | null = null;
let _stateBatchDirty = false;
let _stateBatchCommitPending = false;
const STATE_REV_KEY = "keep.stateRev";
let _cachedStateRev = 0;
let _cachedDomainState: KeepDomainState | null = null;
let _lastWrittenStateJson: string | null = null;
let _lastWrittenStateRev = 0;
let _nextStateRev = 0;
const LIVE_COALESCE_WINDOW_MS = 50;
const _daemonHomeCache = new Map<string, string>();
const _daemonHomePending = new Map<string, Promise<string>>();
const _lastSeqByCore = new Map<string, number>();
/** A settings ACK and the peer sequence history its seq belongs to. */
interface SettingsAck {
  seq: number;
  history: string | null;
}
const _settingsAckSeqByMachine = new Map<string | null, SettingsAck>();
/** The sequence history (`MachineStateSnapshot.history`) of the latest snapshot per machine. */
const _settingsHistoryByMachine = new Map<string | null, string | null>();

/** Drops ACK watermarks that a snapshot requested after them supersedes; such a snapshot may
 *  come from a new sequence history (restored store), so its lower head_seq is not stale. */
function releaseSettingsAcks(before: Map<string | null, SettingsAck>, only?: string | null): void {
  for (const [machine, ack] of before) {
    if (only !== undefined && machine !== only) continue;
    if (_settingsAckSeqByMachine.get(machine) === ack) _settingsAckSeqByMachine.delete(machine);
  }
}
const TRANSIENT_RPC_IDLE_MS = 30000;
const _pendingDeletedTabs = new Set<string>();

function publishPendingDeletedTabs(): void {
  const out: Record<string, boolean> = {};
  for (const id of _pendingDeletedTabs) {
    if (id) out[id] = true;
  }
  setShared("keep.pendingDeletedTabs", out);
}

const FOCUS_RETAIN_TTL_MS = 8000;
const FOCUS_VANISH_WINDOW_MS = 4000;
const FOCUS_VANISH_HOLD_MS = 1200;
const USER_SELECT_GRACE_MS = 1500;
const NEW_TAB_GRACE_MS = 5000;
const SEEN_TABS_CAP = 512;
const FOCUS_SELECT_THROTTLE_MS = 80;
const FOCUS_MAX_ATTEMPTS = 8;

function getPendingDeletedTabsSet(): Set<string> {
  const out = new Set(_pendingDeletedTabs);
  const sh = typeof shared === "function" ? shared("keep.pendingDeletedTabs") : null;
  if (Array.isArray(sh)) {
    for (const id of sh) {
      if (id) out.add(id);
    }
  } else if (sh && typeof sh === "object") {
    for (const [id, v] of Object.entries(sh)) {
      if (id && v) out.add(id);
    }
  }
  return out;
}

function paneTabHasDormant(allPanes: any[], tabId: string | null | undefined): boolean {
  return Boolean(
    tabId &&
      Array.isArray(allPanes) &&
      allPanes.some((p) => p.tab === tabId && (p.mod === "keep-dormant" || p.mod === "t3-dormant"))
  );
}

function paneTabHasLiveTerm(allPanes: any[], allTerms: any[], tabId: string | null | undefined): boolean {
  if (!tabId || !Array.isArray(allPanes)) return false;
  const termMap = new Map((Array.isArray(allTerms) ? allTerms : []).map((t) => [t.address, t]));
  return allPanes.some((p) => p.tab === tabId && Boolean(p.terminal) && termMap.get(p.terminal)?.state !== "finished");
}

function collectSpaceTabIds(allSpaces: any[]): string[] {
  if (!Array.isArray(allSpaces)) return [];
  const out: string[] = [];
  for (const sp of allSpaces) {
    if (!Array.isArray(sp?.tabs)) continue;
    for (const tb of sp.tabs) {
      if (tb?.id) out.push(tb.id);
    }
  }
  return out;
}

function updateSeenAndNewTabs(
  prev: Record<string, any> | null,
  curTabIds: string[],
  now: number
): {
  seenTabs: Record<string, true>;
  recentNewTabs: Record<string, number>;
  hasSeenBaseline: boolean;
  changed: boolean;
} {
  const prevSeen = prev?.seenTabs && typeof prev.seenTabs === "object" ? (prev.seenTabs as Record<string, true>) : {};
  const hasBaseline = Boolean(prev?.hasSeenBaseline) || Object.keys(prevSeen).length > 0;
  const prevRecent =
    prev?.recentNewTabs && typeof prev.recentNewTabs === "object" ? (prev.recentNewTabs as Record<string, number>) : {};

  let recentNewTabs: Record<string, number> = prevRecent;
  let recentChanged = false;
  for (const [id, ts] of Object.entries(prevRecent)) {
    if (!(typeof ts === "number" && now - ts <= NEW_TAB_GRACE_MS)) {
      if (!recentChanged) {
        recentNewTabs = {};
        for (const [k, v] of Object.entries(prevRecent)) {
          if (typeof v === "number" && now - v <= NEW_TAB_GRACE_MS) recentNewTabs[k] = v;
        }
        recentChanged = true;
      }
      break;
    }
  }

  let seenTabs: Record<string, true> = prevSeen;
  let seenChanged = false;
  if (curTabIds.length > 0) {
    for (const id of curTabIds) {
      if (!seenTabs[id]) {
        if (!seenChanged) {
          seenTabs = { ...prevSeen };
          seenChanged = true;
        }
        seenTabs[id] = true;
        if (hasBaseline) {
          if (!recentChanged) {
            recentNewTabs = { ...recentNewTabs };
            recentChanged = true;
          }
          recentNewTabs[id] = now;
        }
      }
    }
    if (seenChanged) {
      const keys = Object.keys(seenTabs);
      if (keys.length > SEEN_TABS_CAP) {
        const keep = new Set<string>(curTabIds);
        for (const id of Object.keys(recentNewTabs)) keep.add(id);
        let toDrop = keys.length - SEEN_TABS_CAP;
        const trimmed: Record<string, true> = {};
        for (const id of keys) {
          if (toDrop > 0 && !keep.has(id)) {
            toDrop--;
            continue;
          }
          trimmed[id] = true;
        }
        seenTabs = trimmed;
      }
    }
  }

  const hasSeenBaseline = hasBaseline || curTabIds.length > 0;
  const changed = seenChanged || recentChanged || hasSeenBaseline !== Boolean(prev?.hasSeenBaseline);
  return { seenTabs, recentNewTabs, hasSeenBaseline, changed };
}

function isRecentlyCreatedTab(
  tabId: string | null | undefined,
  track: Record<string, any> | null,
  now = Date.now(),
  minCreatedAt = 0
): boolean {
  if (!tabId) return false;
  const createdAt = Number(track?.recentNewTabs?.[tabId] || 0);
  return createdAt > 0 && now - createdAt <= NEW_TAB_GRACE_MS && createdAt >= minCreatedAt;
}

function isRawSessionUnloaded(
  tabId: string | null | undefined,
  projectedExisting: Partial<SessionView> | null = null
): boolean {
  if (!tabId) return projectedExisting?.residency === "unloaded";
  const rawRec = lookupSessionView(rawDomainState().sessions, tabId);
  if (rawRec) return rawRec.residency === "unloaded";
  return projectedExisting?.residency === "unloaded";
}

export function armFocusRetain(tabId: string | null | undefined, kind = "unload"): void {
  if (!tabId || (typeof checking === "function" && checking())) return;
  const now = Date.now();
  setShared("keep.focusRetain", {
    tabId,
    kind,
    startedAt: now,
    expiresAt: now + FOCUS_RETAIN_TTL_MS,
    lastSelectAt: 0,
    attempts: 0,
  });
}

export function clearFocusRetain(tabId: string | null = null): void {
  if (typeof checking === "function" && checking()) return;
  const cur = shared("keep.focusRetain") as Record<string, any> | null;
  if (!cur) return;
  if (!tabId || cur.tabId === tabId) {
    setShared("keep.focusRetain", null);
  }
}

export function trackObservedFocus(
  activeFocused: any,
  allSpaces: any[],
  allPanes: any[] | null = null,
  allTerms: any[] | null = null
): Record<string, any> | null {
  if (typeof checking === "function" && checking()) return null;
  const curTab = activeFocused?.tab || null;
  const curPanes = Array.isArray(allPanes) ? allPanes : typeof panes === "function" ? panes() : [];
  const curTerms = Array.isArray(allTerms) ? allTerms : typeof terminals === "function" ? terminals() : [];
  const curTabHasDormant = paneTabHasDormant(curPanes, curTab);
  const curTabHasLiveTerm = paneTabHasLiveTerm(curPanes, curTerms, curTab);
  const curTabIds = collectSpaceTabIds(allSpaces);
  const prev = (shared("keep.focusTrack") as Record<string, any> | null) || null;
  const now = Date.now();
  const {
    seenTabs,
    recentNewTabs,
    hasSeenBaseline,
    changed: tabRegistryChanged,
  } = updateSeenAndNewTabs(prev, curTabIds, now);
  if (prev && prev.currentTab === curTab) {
    const prevWasDormant = Boolean(prev.currentTabHasDormant);
    const prevHadLiveTerm = Boolean(prev.currentTabHadLiveTerm);
    if (prevWasDormant !== curTabHasDormant || prevHadLiveTerm !== curTabHasLiveTerm || tabRegistryChanged) {
      const updated = {
        ...prev,
        currentTabHasDormant: curTabHasDormant,
        currentTabHadLiveTerm: curTabHasLiveTerm,
        currentTabDormantSince: curTabHasDormant ? (!prevWasDormant ? now : (prev.currentTabDormantSince ?? 0)) : null,
        seenTabs,
        recentNewTabs,
        hasSeenBaseline,
      };
      setShared("keep.focusTrack", updated);
      return updated;
    }
    return prev;
  }
  const prevTab = prev?.currentTab || null;
  const pendingDel = getPendingDeletedTabsSet();
  const prevTabStillInSpaces = Boolean(
    prevTab && Array.isArray(allSpaces) && allSpaces.some((sp) => sp.tabs?.some((tb: any) => tb.id === prevTab))
  );
  const prevTabHasDormant = paneTabHasDormant(curPanes, prevTab);
  const prevTabHasLiveTerm = paneTabHasLiveTerm(curPanes, curTerms, prevTab);
  const prevWasDormant = Boolean(prev?.currentTabHasDormant);
  const prevHadLiveTerm = Boolean(prev?.currentTabHadLiveTerm);
  const curTabIsNew = Boolean(curTab && recentNewTabs[curTab] && now - recentNewTabs[curTab] <= NEW_TAB_GRACE_MS);
  const prevTabLostLiveTermWhileDormant = Boolean(prevTabHasDormant && prevHadLiveTerm && !prevTabHasLiveTerm);
  const prevTabBecameDormant = Boolean(
    prevTab &&
      prevTabHasDormant &&
      (!prevWasDormant || prevTabLostLiveTermWhileDormant || !isRawSessionUnloaded(prevTab))
  );
  const prevTabBecameLive = Boolean(prevTab && prevWasDormant && !prevTabHasDormant && prevTabHasLiveTerm);
  const prevTabVanished = Boolean(
    prevTab &&
      !curTabIsNew &&
      !pendingDel.has(prevTab) &&
      (!prevTabStillInSpaces || prevTabBecameDormant || prevTabBecameLive)
  );
  const prevTabTransitionKind = !prevTabVanished
    ? null
    : prevTabBecameDormant
      ? "unload"
      : prevTabBecameLive
        ? "resume"
        : "vanished";
  let nextTrack: Record<string, any>;
  if (
    !prevTab &&
    !curTabIsNew &&
    prev?.prevTab &&
    prev.prevTabVanished &&
    curTab &&
    curTab !== prev.prevTab &&
    now - (prev.changedAt || 0) < 1000
  ) {
    nextTrack = {
      currentTab: curTab,
      currentTabHasDormant: curTabHasDormant,
      currentTabHadLiveTerm: curTabHasLiveTerm,
      currentTabDormantSince: curTabHasDormant ? 0 : null,
      seenTabs,
      recentNewTabs,
      hasSeenBaseline,
      prevTab: prev.prevTab,
      prevTabVanished: true,
      prevTabTransitionKind: prev.prevTabTransitionKind || "vanished",
      prevTabEnteredAt: prev.prevTabEnteredAt || 0,
      changedAt: prev.changedAt,
    };
  } else {
    nextTrack = {
      currentTab: curTab,
      currentTabHasDormant: curTabHasDormant,
      currentTabHadLiveTerm: curTabHasLiveTerm,
      currentTabDormantSince: curTabHasDormant ? 0 : null,
      seenTabs,
      recentNewTabs,
      hasSeenBaseline,
      prevTab,
      prevTabVanished,
      prevTabTransitionKind,
      prevTabEnteredAt: prev?.changedAt || 0,
      changedAt: now,
    };
  }
  setShared("keep.focusTrack", nextTrack);
  return nextTrack;
}

function isUserSelectedTab(
  tabId: string | null | undefined,
  track: Record<string, any> | null,
  lastUserSel: Record<string, any> | null,
  now = Date.now()
): boolean {
  if (!tabId || !lastUserSel || lastUserSel.tabId !== tabId) return false;
  const selAt = Number(lastUserSel.at || 0);
  if (!selAt || now - selAt > 5000) return false;
  const changedAt = Number(track?.changedAt || 0);
  const prevEnteredAt = Number(track?.prevTabEnteredAt || 0);
  return selAt >= Math.max(prevEnteredAt, changedAt - USER_SELECT_GRACE_MS);
}

function shouldRetainFocusForTransition(
  tabId: string | null | undefined,
  activeFocused: any,
  allSpaces: any[] | null = null,
  allPanes: any[] | null = null,
  allTerms: any[] | null = null
): boolean {
  if (!tabId) return false;
  const effSpaces = Array.isArray(allSpaces) ? allSpaces : typeof spaces === "function" ? spaces() : [];
  trackObservedFocus(activeFocused, effSpaces, allPanes, allTerms);
  const now = Date.now();
  const track = shared("keep.focusTrack") as Record<string, any> | null;
  const lastUserSel = shared("keep.lastUserSelect") as Record<string, any> | null;
  if (activeFocused?.tab === tabId) {
    if (
      lastUserSel &&
      lastUserSel.tabId !== tabId &&
      now - (lastUserSel.at || 0) < USER_SELECT_GRACE_MS &&
      (lastUserSel.at || 0) >= (track?.changedAt || 0)
    ) {
      return false;
    }
    return true;
  }
  if (track?.prevTab === tabId && track.prevTabVanished && now - (track.changedAt || 0) < FOCUS_VANISH_WINDOW_MS) {
    if (isUserSelectedTab(activeFocused?.tab, track, lastUserSel, now)) {
      return false;
    }
    if (
      isRecentlyCreatedTab(
        activeFocused?.tab,
        track,
        now,
        Math.max(Number(track?.prevTabEnteredAt || 0), Number(track?.changedAt || 0) - USER_SELECT_GRACE_MS)
      )
    ) {
      return false;
    }
    if (
      lastUserSel &&
      lastUserSel.tabId !== tabId &&
      (lastUserSel.at || 0) >= Math.max(track?.prevTabEnteredAt || 0, (track?.changedAt || 0) - USER_SELECT_GRACE_MS) &&
      now - (lastUserSel.at || 0) < 5000
    ) {
      return false;
    }
    return true;
  }
  return false;
}

export function reconcileFocusRetain(
  nextState: KeepState | null,
  activeFocused: any,
  allSpaces: any[],
  allPanes: any[] | null = null,
  allTerms: any[] | null = null
): { active: boolean; restoring: boolean; suppressMarkSeen: boolean } {
  if (typeof checking === "function" && checking()) {
    return { active: false, restoring: false, suppressMarkSeen: false };
  }
  const curPanes = Array.isArray(allPanes) ? allPanes : typeof panes === "function" ? panes() : [];
  const curTerms = Array.isArray(allTerms) ? allTerms : typeof terminals === "function" ? terminals() : [];
  const track = trackObservedFocus(activeFocused, allSpaces, curPanes, curTerms);
  const now = Date.now();
  const pendingDel = getPendingDeletedTabsSet();
  const lastUserSel = shared("keep.lastUserSelect") as Record<string, any> | null;
  let retain = shared("keep.focusRetain") as Record<string, any> | null;
  if (!retain?.tabId) {
    const prevTab = track?.prevTab || null;
    const userSelectedCurrent = isUserSelectedTab(activeFocused?.tab, track, lastUserSel, now);
    if (
      prevTab &&
      activeFocused?.tab &&
      activeFocused.tab !== prevTab &&
      track?.prevTabVanished &&
      !pendingDel.has(prevTab) &&
      !userSelectedCurrent
    ) {
      if (
        (track.prevTabTransitionKind === "unload" || track.prevTabTransitionKind === "resume") &&
        now - (track.changedAt || 0) < FOCUS_VANISH_WINDOW_MS
      ) {
        armFocusRetain(prevTab, track.prevTabTransitionKind);
        retain = shared("keep.focusRetain") as Record<string, any> | null;
      } else if (now - (track.changedAt || 0) < FOCUS_VANISH_HOLD_MS) {
        return { active: true, restoring: false, suppressMarkSeen: true };
      }
    }
    if (!retain?.tabId) {
      return { active: false, restoring: false, suppressMarkSeen: false };
    }
  }
  const expired = now > (retain.expiresAt || 0);
  const deleted = pendingDel.has(retain.tabId);
  const retainEnteredAt =
    track?.currentTab === retain.tabId
      ? Number(track?.changedAt || 0)
      : track?.prevTab === retain.tabId
        ? Number(track?.prevTabEnteredAt || 0)
        : 0;
  const userSelectedElsewhere = Boolean(
    lastUserSel &&
      lastUserSel.tabId !== retain.tabId &&
      now - (lastUserSel.at || 0) < 5000 &&
      (lastUserSel.at || 0) >= Math.max(retainEnteredAt, (retain.startedAt || 0) - USER_SELECT_GRACE_MS)
  );
  const switchedToNewTab = Boolean(
    activeFocused?.tab &&
      activeFocused.tab !== retain.tabId &&
      isRecentlyCreatedTab(
        activeFocused.tab,
        track,
        now,
        Math.max(retainEnteredAt, (retain.startedAt || 0) - USER_SELECT_GRACE_MS)
      )
  );
  const maxed = (retain.attempts || 0) >= FOCUS_MAX_ATTEMPTS;
  if (expired || deleted || userSelectedElsewhere || switchedToNewTab || maxed) {
    setShared("keep.focusRetain", null);
    return { active: false, restoring: false, suppressMarkSeen: false };
  }

  const tabInSpaces = allSpaces.some((sp) => sp.tabs?.some((tb: any) => tb.id === retain!.tabId));
  const termMap = new Map(curTerms.map((t) => [t.address, t]));
  const tabPanes = curPanes.filter((p) => p.tab === retain!.tabId);
  const livePane = tabPanes.find((p) => Boolean(p.terminal) && termMap.get(p.terminal)?.state !== "finished") || null;
  const targetReady =
    retain.kind === "unload"
      ? tabPanes.some((p) => p.mod === "keep-dormant" || p.mod === "t3-dormant")
      : Boolean(livePane);

  if (targetReady && activeFocused?.tab === retain.tabId) {
    // Swapping keep-dormant -> terminal on the active tab leaves GPUI focus on the destroyed mod
    // handle even when tab/pane IDs look valid; explicitly focus the live terminal pane once.
    if (retain.kind === "resume" && livePane?.pane) {
      run("pane.focus", { pane: livePane.pane });
    }
    setShared("keep.focusRetain", null);
    return { active: false, restoring: false, suppressMarkSeen: false };
  }

  if (tabInSpaces && targetReady && activeFocused?.tab !== retain.tabId) {
    if (now - (retain.lastSelectAt || 0) >= FOCUS_SELECT_THROTTLE_MS) {
      setShared("keep.focusRetain", {
        ...retain,
        lastSelectAt: now,
        attempts: (retain.attempts || 0) + 1,
      });
      run("tab.select", { id: retain.tabId });
    }
    return { active: true, restoring: true, suppressMarkSeen: true };
  }

  return {
    active: true,
    restoring: false,
    suppressMarkSeen: Boolean(activeFocused?.tab && activeFocused.tab !== retain.tabId),
  };
}
const ACTION_QUEUE_SHARED_KEY = "keep.rpcActions";
const ACTION_FLIGHT_SHARED_KEY = "keep.rpcActionFlight";
const ACTION_QUEUE_MAX_ENTRIES = 50;
const ACTION_STALE_TTL_MS = 15000;
const HEADER_OWNER_SHARED_KEY = "keep.headerOwnerAlive";
let _headerSlotId: string | null = null;
let _actionSeq = 0;

type ActionEntry = Record<string, any>;

function readActionFlight(): ActionEntry[] {
  const raw = shared(ACTION_FLIGHT_SHARED_KEY);
  return Array.isArray(raw) ? raw : [];
}

function writeActionFlight(next: ActionEntry[]): void {
  setShared(ACTION_FLIGHT_SHARED_KEY, next);
}

function actionMetaKey(entry: ActionEntry): string {
  return entry.metaKey || entry.tabId;
}

function actionMatchesTab(entry: ActionEntry, tabId?: string | null, metaKey?: string | null): boolean {
  return entry.tabId === tabId || (metaKey != null && actionMetaKey(entry) === metaKey);
}

function isResumeAction(entry: ActionEntry | null | undefined): boolean {
  return entry?.kind === "resume" || entry?.kind === "compound_shelf";
}

function listVisibleActions(): ActionEntry[] {
  return [...readRpcActions(), ...readActionFlight()];
}

function hasVisibleAction(
  kind: "unload" | "resume",
  tabId: string | null | undefined,
  metaKey?: string | null
): boolean {
  return listVisibleActions().some((entry) => {
    if (!entry) return false;
    if (kind === "unload" ? entry.kind !== "unload" : !isResumeAction(entry)) return false;
    return actionMatchesTab(entry, tabId, metaKey);
  });
}

function handOffLifecycleAction(entry: ActionEntry, delegated: boolean): string {
  const flight = readActionFlight();
  const queued = delegated
    ? flight.find((item) => item.kind === entry.kind && actionMatchesTab(item, entry.tabId, entry.metaKey))
    : null;
  const now = Date.now();
  const id = queued?.id || nextActionId(now);
  const active = {
    ...queued,
    ...entry,
    id,
    createdAt: queued?.createdAt ?? now,
    phase: "handed-off",
    owner: _daemonSyncOwner ? _headerSlotId : null,
  };
  writeActionFlight(queued ? flight.map((item) => (item === queued ? active : item)) : [...flight, active]);
  return id;
}

function nextActionId(now: number): string {
  return `act-${now}-${++_actionSeq}-${Math.random().toString(36).slice(2, 7)}`;
}

function endActionFlightMatching(pred: (entry: ActionEntry) => boolean): void {
  const prev = readActionFlight();
  if (prev.length === 0) return;
  const next = prev.filter((entry) => !pred(entry));
  if (next.length !== prev.length) writeActionFlight(next);
}

interface LifecycleHint {
  startedAt: number;
  checkingResult: boolean;
  dormantPane: string | null;
  patch?: Partial<SessionView>;
  intent?: PendingIntent | null;
}

interface FlightHints {
  unloadingByTab: Record<string, LifecycleHint>;
  resumingByTab: Record<string, LifecycleHint>;
  checkingResult: boolean;
}

function derivedFlightMaps(): FlightHints {
  const unloadingByTab: FlightHints["unloadingByTab"] = {};
  const resumingByTab: FlightHints["resumingByTab"] = {};
  let checkingResult = false;
  for (const entry of listVisibleActions()) {
    if (!entry) continue;
    const metaKey = actionMetaKey(entry);
    const { createdAt: startedAt, tabId } = entry;
    const unknown = entry.phase === "sent-unknown";
    const hints = entry.kind === "unload" ? unloadingByTab : isResumeAction(entry) ? resumingByTab : null;
    if (hints) {
      checkingResult ||= unknown;
      const hint: LifecycleHint = {
        startedAt,
        checkingResult: unknown,
        dormantPane: entry.dormantPane ?? null,
        patch: entry.patch,
        intent: entry.intent ?? null,
      };
      if (tabId) hints[tabId] = hint;
      if (metaKey && metaKey !== tabId) hints[metaKey] = hint;
    }
  }
  return { unloadingByTab, resumingByTab, checkingResult };
}

function toastNotSent(entries: ActionEntry[]): void {
  if (entries.length && !(typeof checking === "function" && checking())) showToast(t("toast.notSent"));
}

function snapshotUnloadedMap(sessionsMap: Record<string, SessionView> | null | undefined): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const [k, rec] of Object.entries(sessionsMap || {})) {
    if (rec && typeof rec === "object") out.set(k, rec.residency === "unloaded");
  }
  return out;
}

function retainFocusForUnloadedTransitions(
  prevUnloadedMap: Map<string, boolean>,
  nextSessionsMap: Record<string, SessionView>
): void {
  if (!prevUnloadedMap || !nextSessionsMap) return;
  const curFocused = typeof focused === "function" ? focused() : null;
  const allSpaces = typeof spaces === "function" ? spaces() : [];
  const allPanes = typeof panes === "function" ? panes() : [];
  const allTerms = typeof terminals === "function" ? terminals() : [];
  for (const [tabKey, rec] of Object.entries(nextSessionsMap)) {
    if (!rec || !prevUnloadedMap.has(tabKey)) continue;
    const wasUnloaded = Boolean(prevUnloadedMap.get(tabKey));
    const isUnloaded = rec.residency === "unloaded";
    if (!wasUnloaded && isUnloaded) {
      if (shouldRetainFocusForTransition(tabKey, curFocused, allSpaces, allPanes, allTerms)) {
        armFocusRetain(tabKey, "unload");
      }
    } else if (wasUnloaded && !isUnloaded) {
      if (shouldRetainFocusForTransition(tabKey, curFocused, allSpaces, allPanes, allTerms)) {
        armFocusRetain(tabKey, "resume");
      }
    }
  }
}
const OUTBOX_SHARED_KEY = "keep.rpcOutbox";
const OUTBOX_MAX_ENTRIES = 200;
const LOCAL_DAEMON_START_COOLDOWN_MS = 10000;
const SILENT_DROP_OUTBOX_ERR_CODES = new Set(["deleted", "thread_deleted", "session_deleted"]);
const SILENT_OUTBOX_METHODS = new Set(["session.mark_seen", "session.ack_dormant_pane"]);
const MUTATION_RPC_OPTIONS = { timeoutMs: 20000 };
let _outboxSeq = 0;
let _outboxFlushRunning = false;
let _outboxFlushToken = 0;
const OUTBOX_RECONCILE_DELAY_MS = 1500;
let _settingsExpiryAt = Infinity;
let _cancelSettingsExpiry: (() => void) | null = null;
let _localStartAttemptedAt = 0;
let _localStartInFlight = false;
const _syncedMachines = new Set();

function clearTransientIdleTimer() {
  if (_cancelTransientIdleTimer) {
    _cancelTransientIdleTimer();
    _cancelTransientIdleTimer = null;
  }
}

function touchTransientIdleTimer() {
  clearTransientIdleTimer();
  if (_daemonSyncOwner || !_daemonClient || (typeof checking === "function" && checking())) return;
  _cancelTransientIdleTimer = scheduleSafeTimer(TRANSIENT_RPC_IDLE_MS, () => {
    _cancelTransientIdleTimer = null;
    if (_daemonSyncOwner || !_daemonClient) return;
    if (_daemonClient.pendingCount?.() > 0) {
      touchTransientIdleTimer();
      return;
    }
    const stale = _daemonClient;
    _daemonClient = null;
    stale.disconnect({ keepReconnectFalse: true }).catch(() => {});
  });
}

function clearOutboxReconcile(): void {
  _cancelOutboxReconcile?.();
  _cancelOutboxReconcile = null;
}

function unknownSettingsExpiry(entry: OutboxEntry): number {
  if (entry.phase !== "sent-unknown" || !entry.method.startsWith("settings.")) return Infinity;
  return entry.settingsCheckUntil ?? entry.createdAt + MUTATION_RPC_OPTIONS.timeoutMs;
}

function clearSettingsExpiry(): void {
  _cancelSettingsExpiry?.();
  _cancelSettingsExpiry = null;
  _settingsExpiryAt = Infinity;
}

function cancelFailedSettings(queue: OutboxEntry[], failed: (entry: OutboxEntry) => boolean) {
  const failedTargets = new Set<string>();
  let cancelledSnooze = false;
  const remaining = queue.filter((entry) => {
    if (failed(entry)) {
      failedTargets.add(outboxScopeCore(entry));
      return false;
    }
    if (!entry.phase && entry.method === "session.snooze" && failedTargets.has(outboxScopeCore(entry))) {
      cancelledSnooze = true;
      return false;
    }
    return true;
  });
  return { remaining, cancelledSnooze };
}

function toastOutboxFailure(cancelledSnooze: boolean, message: string | null): void {
  if (cancelledSnooze) showToast(t("toast.snoozeSettingsUnconfirmed"));
  else if (message) showToast(message);
}

/** A failed archive names its thread, which is back where it was. */
function outboxFailureText(entry: OutboxEntry, reason: string): string {
  return entry.archivedTitle ? t("toast.archiveFailed", { title: entry.archivedTitle, reason }) : reason;
}

/** Offers Undo once the daemon has archived the thread, unless a later action already took it back. */
function toastArchived(entry: OutboxEntry): void {
  const { archivedTitle: title, threadKey } = entry;
  if (!title || !threadKey || lookupSessionView(getState().sessions, threadKey)?.shelf !== "archived") return;
  showToast(t("toast.archived", { title }), { type: "unarchive", tabId: threadKey });
}

function scheduleSettingsExpiry(): void {
  if (!_daemonSyncOwner) return;
  let earliest = Infinity;
  for (const entry of readRpcOutbox()) earliest = Math.min(earliest, unknownSettingsExpiry(entry));
  if (earliest === _settingsExpiryAt) return;
  clearSettingsExpiry();
  if (!Number.isFinite(earliest)) return;
  _settingsExpiryAt = earliest;
  _cancelSettingsExpiry = scheduleSafeTimer(Math.max(1, earliest - Date.now()), () => {
    _settingsExpiryAt = Infinity;
    _cancelSettingsExpiry = null;
    const now = Date.now();
    const queue = readRpcOutbox();
    // Metadata FIFO only holds on the same connection, so expiry abandons the result and cancels dependent Snoozes.
    const { remaining, cancelledSnooze } = cancelFailedSettings(queue, (entry) => unknownSettingsExpiry(entry) <= now);
    if (remaining.length !== queue.length) {
      setShared(OUTBOX_SHARED_KEY, remaining);
      toastOutboxFailure(cancelledSnooze, t("toast.resultUnknown"));
      flushDaemonRpcOutbox().catch(() => {});
    }
    scheduleSettingsExpiry();
  });
}

function scheduleOutboxReconcile(): void {
  if (!_daemonSyncOwner || !_daemonClient?.isConnected() || _cancelOutboxReconcile) return;
  if (
    !readRpcOutbox().some((entry) => entry.phase === "sent-unknown") &&
    !readActionFlight().some((entry) => entry.phase === "sent-unknown")
  )
    return;
  _cancelOutboxReconcile = scheduleSafeTimer(OUTBOX_RECONCILE_DELAY_MS, () => {
    _cancelOutboxReconcile = null;
    const machines = new Set<string | null>();
    for (const entry of readRpcOutbox()) {
      if (entry.phase !== "sent-unknown") continue;
      const machine = outboxMachine(entry);
      if (machine !== undefined) machines.add(machine);
    }
    for (const entry of readActionFlight()) {
      if (entry.phase === "sent-unknown") machines.add(entry.machine);
    }
    for (const machine of machines) void requestResultSnapshot(machine);
  });
}

function toRpcTargetParams(
  target: string | { targetCore?: string; target_core?: string; machine?: string | null } | null | undefined
): Record<string, any> {
  if (!target) return {};
  if (typeof target === "string") {
    return target === "local" ? {} : { machine: target };
  }
  if (typeof target === "object") {
    const out: Record<string, any> = {};
    if (target.targetCore) out.target_core = target.targetCore;
    if (target.target_core) out.target_core = target.target_core;
    if (target.machine) out.machine = target.machine;
    return out;
  }
  return {};
}

interface OutboxEntry {
  id: string;
  createdAt: number;
  method: string;
  params: Record<string, any>;
  threadKey: string | null;
  intent?: PendingIntent | null;
  patch: Record<string, any> | null;
  projectKey: string | null;
  projectPatch: Record<string, any> | null;
  projectRemove: boolean;
  dedupeKey: string | null;
  phase?: "handed-off" | "sent-unknown";
  owner?: string | null;
  settingsCheckUntil?: number;
  /** Project edits keyed by setting, composed onto confirmed settings at send time. */
  projectOverrideDeltas?: ProjectOverrideDeltas;
  /** Title of a thread the user archived, for the message about the daemon's answer. */
  archivedTitle?: string;
}

function readRpcOutbox(): OutboxEntry[] {
  const snap = getActiveFrameSnapshot();
  if (snap && "outbox" in snap.core) return snap.core.outbox;
  const raw = shared(OUTBOX_SHARED_KEY);
  const res = Array.isArray(raw) ? raw : [];
  if (snap) snap.core.outbox = res;
  return res;
}

function enqueueDaemonMutation({
  method,
  params = {},
  threadKey = null,
  intent = null,
  patch = null,
  projectKey = null,
  projectPatch = null,
  projectRemove = false,
  dedupeKey = null,
  projectOverrideDeltas,
  archivedTitle,
}: {
  method: string;
  params?: Record<string, any>;
  threadKey?: string | null;
  intent?: PendingIntent | null;
  patch?: Record<string, any> | null;
  projectKey?: string | null;
  projectPatch?: Record<string, any> | null;
  projectRemove?: boolean;
  dedupeKey?: string | null;
  projectOverrideDeltas?: ProjectOverrideDeltas;
  archivedTitle?: string;
}): OutboxEntry | null {
  if (typeof checking === "function" && checking()) return null;
  if (!method) return null;
  const now = Date.now();
  const prev = readRpcOutbox();
  let next = dedupeKey ? prev.filter((item) => item.phase || item.dedupeKey !== dedupeKey) : prev.slice();
  const entry: OutboxEntry = {
    id: `${now}-${++_outboxSeq}-${Math.random().toString(36).slice(2, 7)}`,
    createdAt: now,
    method,
    params,
    threadKey,
    ...(intent ? { intent } : {}),
    patch,
    projectKey,
    projectPatch,
    projectRemove: Boolean(projectRemove),
    dedupeKey,
    ...(projectOverrideDeltas ? { projectOverrideDeltas } : {}),
    ...(archivedTitle ? { archivedTitle } : {}),
  };
  next.push(entry);
  if (next.length > OUTBOX_MAX_ENTRIES) {
    const evict = next.findIndex((item) => !item.phase);
    const dropped = next[evict];
    if (dropped === entry) {
      if (!SILENT_OUTBOX_METHODS.has(method)) showToast(outboxFailureText(entry, t("toast.notSent")));
      return null;
    }
    if (dropped.method.startsWith("settings.")) {
      const { remaining, cancelledSnooze } = cancelFailedSettings(next, (item) => item.id === dropped.id);
      next = remaining;
      toastOutboxFailure(cancelledSnooze, t("toast.notSent"));
    } else {
      next.splice(evict, 1);
      if (!SILENT_OUTBOX_METHODS.has(dropped.method)) showToast(outboxFailureText(dropped, t("toast.notSent")));
    }
  }
  const admitted = next.at(-1) === entry;
  if (admitted) markOutboxDocWrite(entry);
  setShared(OUTBOX_SHARED_KEY, next);
  if (_daemonSyncOwner && _daemonClient && _daemonClient.isConnected()) {
    flushDaemonRpcOutbox().catch(() => {});
  } else if (isDaemonConnected()) {
    try {
      run("keep-header.flush_outbox");
    } catch {}
  }
  return admitted ? entry : null;
}

function removeOutboxMatching(predicate: (item: OutboxEntry) => boolean): void {
  const prev = readRpcOutbox();
  const next = prev.filter((item) => item.phase || !predicate(item));
  if (next.length !== prev.length) setShared(OUTBOX_SHARED_KEY, next);
}

function removeOutboxEntryById(entryId: string): void {
  const latest = readRpcOutbox();
  if (latest.length === 0) return;
  const filtered = latest.filter((item) => item?.id !== entryId);
  if (filtered.length !== latest.length) {
    setShared(OUTBOX_SHARED_KEY, filtered);
  }
}

function outboxScopeCore(entry: OutboxEntry): string {
  const local = _daemonClient?.statusInfo?.localCoreId || "local";
  const target = entry.params.target_core?.trim();
  if (target && target !== "local" && target !== "all" && target !== local) return target;
  const machine = entry.params.machine?.trim();
  if (!machine || machine === "local" || machine === "all") return local;
  return getDaemonPeers().find((peer) => peer.name === machine)?.core_id || machine;
}

function outboxWithUnknownResult(entry: OutboxEntry): OutboxEntry {
  if (entry.method.startsWith("settings.")) {
    const settingsCheckUntil = entry.settingsCheckUntil ?? Date.now() + MUTATION_RPC_OPTIONS.timeoutMs;
    return { ...entry, phase: "sent-unknown", settingsCheckUntil };
  }
  return { ...entry, phase: "sent-unknown" };
}

function markOutboxPhase(entryId: string, phase: "handed-off" | "sent-unknown"): void {
  setShared(
    OUTBOX_SHARED_KEY,
    readRpcOutbox().map((item) => {
      if (item.id !== entryId) return item;
      return phase === "sent-unknown" ? outboxWithUnknownResult(item) : { ...item, phase, owner: _headerSlotId };
    })
  );
}

function outboxMachine(entry: OutboxEntry): string | null | undefined {
  const local = _daemonClient?.statusInfo?.localCoreId || "local";
  const target = entry.params.target_core?.trim();
  if (target && target !== "local" && target !== "all" && target !== local) {
    return getDaemonPeers().find((peer) => peer.core_id === target)?.name;
  }
  const machine = entry.params.machine?.trim();
  return machine && machine !== "local" && machine !== "all" ? machine : null;
}

async function requestResultSnapshot(machine: string | null, reconnect = false): Promise<void> {
  const awaiting = new Set<string>();
  for (const entry of readRpcOutbox()) {
    if (entry.phase === "sent-unknown" && outboxMachine(entry) === machine) awaiting.add(entry.id);
  }
  for (const entry of readActionFlight()) {
    if (entry.phase === "sent-unknown" && entry.machine === machine) awaiting.add(entry.id);
  }
  if (!awaiting.size) return;
  if (reconnect && !hasActiveModTimerEntries()) return;
  const client = reconnect ? ensureRpcClient() : _daemonClient;
  if (!client || (!reconnect && !client.isConnected())) return;
  const readAt = _handoffClock;
  try {
    // An all-machines snapshot has cached peer data. Ask the owner of the mutation.
    const res = await client.request(
      "state.snapshot",
      { machine: machine || "local" },
      { timeoutMs: MUTATION_RPC_OPTIONS.timeoutMs }
    );
    if (client !== _daemonClient || !res?.snapshot || (res.snapshot.machine ?? null) !== machine) return;
    const coreId = res.snapshot.core_id ?? res.local_core_id ?? res.core_id;
    if (typeof coreId !== "string" || !coreId) return;
    const lastSeq = _lastSeqByCore.get(coreId);
    if (lastSeq != null && res.snapshot.head_seq < lastSeq) return;
    applySingleMachineSnapshot(coreId, res.snapshot, awaiting, readAt);
  } catch {
    // A later snapshot or reconnect can still resolve the unknown result.
  }
}

/**
 * The hub stamps a relayed peer reply with the history that ran it. A reply that left before a
 * replacement snapshot can arrive after it; it describes a store that is gone, so its outcome is
 * unknown until a snapshot of the current history shows it.
 */
function replyFromReplacedHistory(machine: string | null | undefined, rpcRes: unknown): boolean {
  if (machine == null || !rpcRes || typeof rpcRes !== "object") return false;
  const replyHistory = (rpcRes as Record<string, unknown>).history;
  if (typeof replyHistory !== "string") return false;
  const installed = _settingsHistoryByMachine.get(machine);
  return installed != null && installed !== replyHistory;
}

/** Applies a mutation reply; returns false when the reply belongs to a replaced history. */
function applyOutboxRpcResult(entry: OutboxEntry, rpcRes: Record<string, any> | null): boolean {
  if (!rpcRes || typeof rpcRes !== "object") return true;
  const machine = outboxMachine(entry);
  if (replyFromReplacedHistory(machine, rpcRes)) return false;
  const replyHistory = typeof rpcRes.history === "string" ? rpcRes.history : null;
  if (entry.method.startsWith("settings.")) {
    const lastSeq = _lastSeqByCore.get(outboxScopeCore(entry));
    if (
      machine !== undefined &&
      rpcRes.settings &&
      typeof rpcRes.settings === "object" &&
      !(lastSeq != null && rpcRes.seq < lastSeq) &&
      !settingsPacketPredatesAck(machine, rpcRes.seq)
    ) {
      if (Number.isFinite(rpcRes.seq)) {
        _settingsAckSeqByMachine.set(machine, {
          seq: rpcRes.seq,
          history: replyHistory ?? _settingsHistoryByMachine.get(machine) ?? null,
        });
      }
      applySyncedMachineSettings(machine, rpcRes.settings, rpcRes.settings_overrides, rpcRes.fleet_settings);
    }
    return true;
  }
  const mAlias =
    outboxMachine(entry) ??
    rpcRes.session?.machine ??
    rpcRes.session?.snapshot?.machine ??
    rpcRes.project?.machine ??
    null;
  mutateState((d) => {
    if (rpcRes.session && typeof rpcRes.session === "object") {
      const norm = normalizeSessionView(rpcRes.session, mAlias == null, mAlias, entry.threadKey);
      if (norm?.id && !isStaleSessionView(norm.id, norm)) {
        d.sessions[norm.id] = norm;
        if (_pendingDeletedTabs.delete(norm.id)) publishPendingDeletedTabs();
      }
    } else if (rpcRes.project && typeof rpcRes.project === "object" && rpcRes.project.folder) {
      const pKey = projectStorageKey(mAlias, rpcRes.project.folder);
      d.projects[pKey] = { ...rpcRes.project, key: pKey, machine: mAlias };
    } else if (rpcRes.removed === true && entry.projectKey) {
      delete d.projects[entry.projectKey];
    } else if (rpcRes.deleted === true && entry.threadKey) {
      delete d.sessions[entry.threadKey];
    }
  });
  return true;
}

function sameSettingValue(expected: unknown, actual: unknown): boolean {
  if (expected === actual) return true;
  if (!expected || !actual || typeof expected !== "object" || typeof actual !== "object") return false;
  if (Array.isArray(expected) !== Array.isArray(actual)) return false;
  const fields = Object.entries(expected);
  const other = actual as Record<string, unknown>;
  return (
    fields.length === Object.keys(other).length &&
    fields.every(([key, value]) => Object.hasOwn(other, key) && sameSettingValue(value, other[key]))
  );
}

function outboxResultMatches(
  entry: Pick<OutboxEntry, "method" | "params" | "threadKey" | "patch"> &
    Partial<Pick<OutboxEntry, "projectKey" | "projectPatch">>,
  state: KeepDomainState,
  machine: string | null
): boolean {
  const session = entry.threadKey ? state.sessions[entry.threadKey] : null;
  const project = entry.projectKey ? state.projects[entry.projectKey] : null;
  switch (entry.method) {
    case "settings.update": {
      if (!machine && entry.params?.scope === "fleet") {
        const fleet = shared("keep.fleetSettings") as KeepSettings | null;
        const patch = entry.params.patch;
        return Boolean(
          fleet && patch && Object.entries(patch).every(([key, value]) => sameSettingValue(value, fleet[key]))
        );
      }
      const overrides = shared("keep.remoteMachineEffective") as Record<string, KeepSettings> | null;
      const synced = machine
        ? overrides?.[normalizeMachineKey(machine)]
        : (shared("keep.syncedSettings") as KeepSettings | null);
      const patch = machine ? aliasProjectKeysInSettingsObj(entry.params.patch, machine) : entry.params.patch;
      return Boolean(
        synced && patch && Object.entries(patch).every(([key, value]) => sameSettingValue(value, synced[key]))
      );
    }
    case "settings.reset_machine": {
      if (!machine && entry.params?.scope === "fleet") {
        const keys: string[] = entry.params.key ? [entry.params.key] : [...FLEET_SYNCED_KEYS];
        const fleet = (shared("keep.fleetSettings") as Record<string, any> | null) || {};
        return keys.every((key) => !Object.hasOwn(fleet, key));
      }
      const keys = entry.params.key
        ? [entry.params.key]
        : entry.params?.scope === "machine"
          ? MACHINE_OVERRIDE_KEYS
          : MACHINE_SCOPED_KEYS;
      if (machine) {
        const overrides = (shared("keep.settings") as KeepSettings | null)?.machineSettings?.[
          normalizeMachineKey(machine)
        ];
        return keys.every((key) => !overrides || !Object.hasOwn(overrides, key));
      }
      const localOv = shared("keep.localSettingsOverrides") as Record<string, any> | null;
      const fleet = (shared("keep.fleetSettings") as Record<string, any> | null) || {};
      const synced = shared("keep.syncedSettings") as KeepSettings | null;
      return Boolean(
        (!localOv || keys.every((key) => !Object.hasOwn(localOv, key))) &&
          synced &&
          keys.every((key) =>
            sameSettingValue(fleet[key] !== undefined ? fleet[key] : DEFAULT_SETTINGS[key], synced[key])
          )
      );
    }
    case "session.delete":
      return !session;
    case "session.settle":
      return session != null && (session.shelf === "settled") === entry.params.settled;
    case "session.pin":
      return session != null && (session.shelf === "pinned") === entry.params.pinned;
    case "session.archive":
      return session != null && (session.shelf === "archived") === entry.params.archived;
    case "session.wake":
      return session != null && session.shelf !== "snoozed" && session.snoozedUntil == null;
    case "session.snooze":
      return session != null && session.snoozedUntil === entry.params.until_ms;
    case "session.dismiss_woke":
      return session != null && session.wake == null;
    case "session.await_children":
      return (
        session != null &&
        (entry.params.awaiting ? session.awaitingChildrenSince != null : session.awaitingChildrenSince == null)
      );
    case "session.rename":
      return (
        session != null && (entry.params.title ? session.title === entry.patch?.title : session.titleSource === "auto")
      );
    case "session.mark_unread":
      return session != null && Boolean(session.unread) === entry.params.unread;
    case "project.remove":
      return !project;
    case "project.set_color":
      return project != null && project.color === entry.projectPatch?.color;
    case "project.set_icon":
      return project != null && (project.icon || null) === (entry.projectPatch?.icon || null);
    case "project.upsert":
    case "project.rename":
      return project != null && project.name === entry.projectPatch?.name;
    default:
      return false;
  }
}

function markOutboxDocWrite({ method, params }: OutboxEntry): void {
  if (
    method.startsWith("session.") &&
    !["session.mark_seen", "session.mark_unread", "session.dismiss_woke", "session.await_children"].includes(method)
  ) {
    markKeepDocWrite({ machine: params.machine ?? null });
  }
}

function reconcileSentUnknown(
  machine: string | null,
  entity?: { kind: "session" | "thread" | "project" | "meta"; key: string },
  awaiting?: ReadonlySet<string>
): void {
  const queue = readRpcOutbox();
  const flight = readActionFlight();
  if (!queue.length && !flight.length) return;
  let disagree: string | null = null;
  const archived: OutboxEntry[] = [];
  const state = rawDomainState();
  const rest = queue.filter((entry) => {
    if (entry.phase !== "sent-unknown" || outboxMachine(entry) !== machine) return true;
    if (awaiting && !awaiting.has(entry.id)) return true;
    if ((entity?.kind === "session" || entity?.kind === "thread") && entry.threadKey !== entity.key) return true;
    if (entity?.kind === "project" && entry.projectKey !== entity.key) return true;
    if (entity?.kind === "meta" && !entry.method.startsWith("settings.")) return true;
    if (!SILENT_OUTBOX_METHODS.has(entry.method) && !outboxResultMatches(entry, state, machine)) {
      // A read is not ordered behind a settings mutation. Only matching settings can release Snooze.
      if (entity || entry.method.startsWith("settings.")) return true;
      disagree = entry.archivedTitle ? outboxFailureText(entry, t("toast.noReply")) : t("toast.resultUnknown");
    } else if (entry.archivedTitle) archived.push(entry);
    return false;
  });
  if (rest.length !== queue.length) {
    setShared(OUTBOX_SHARED_KEY, rest);
    scheduleSettingsExpiry();
  }

  const active = flight.filter((entry) => {
    if (entry.phase !== "sent-unknown" || entry.machine !== machine) return true;
    if (awaiting && !awaiting.has(entry.id)) return true;
    const key = actionMetaKey(entry);
    if (entity && ((entity.kind !== "session" && entity.kind !== "thread") || entity.key !== key)) return true;
    const session = state.sessions[key];
    const matchesShelf =
      !entry.method ||
      outboxResultMatches(
        {
          method: entry.method,
          params: entry.params,
          threadKey: key,
          patch: entry.patch,
        },
        state,
        machine
      );
    if (!session || (session.residency === "unloaded") !== (entry.kind === "unload") || !matchesShelf) {
      if (entity) return true;
      disagree = t("toast.resultUnknown");
    }
    return false;
  });
  if (active.length !== flight.length) writeActionFlight(active);
  archived.forEach(toastArchived);
  if (disagree) showToast(disagree);
  if (rest.length !== queue.length) flushDaemonRpcOutbox().catch(() => {});
}

type MutationRpcError = {
  code?: string;
  message?: string;
  details?: { not_sent?: boolean };
  /** Set by KeepClient: the frame never reached the socket, or the hub reports it never reached the peer. */
  notSent?: boolean;
};

function rpcNotWritten(err: MutationRpcError | null): boolean {
  return err?.notSent === true;
}

function rpcDeliveryUnknown(err: MutationRpcError | null): boolean {
  return (
    err?.code === "timeout" ||
    err?.code === "disconnected" ||
    err?.code === "target_offline" ||
    // A timer torn down after the frame reached write(): the daemon may have run it.
    err?.code === "cancelled" ||
    // A peer write whose reply came from a replaced history: it may have run.
    err?.code === "write_outcome_unknown"
  );
}

/**
 * The daemon replaces the whole override map, so build it from confirmed settings when sending.
 * A delta that changes nothing (a toggle whose Custom rule never took effect) sends no map, so it
 * cannot overwrite an override another client wrote meanwhile. With nothing else left in the
 * patch the entry is dropped and this returns null.
 */
function composeProjectOverrideEntry(entry: OutboxEntry): OutboxEntry | null {
  const machine = outboxMachine(entry);
  const deltas = entry.projectOverrideDeltas;
  if (machine === undefined || !deltas) return entry;
  const mk = normalizeMachineKey(machine);
  const prefix = machine ? `${mk}::` : null;
  const confirmed = mergeSettings(shared("keep.settings"));
  const overrides = machine ? confirmed.machineSettings?.[mk] : confirmed;
  const peer = machine ? (shared("keep.remoteMachineEffective") as Record<string, any> | null)?.[mk] : null;
  const patch = { ...entry.params.patch };
  for (const key of PROJECT_OVERRIDE_MAP_KEYS) {
    const delta = deltas[key];
    if (!delta) continue;
    const base = overrides?.[key] ?? peer?.[key];
    const merged = mergeProjectOverrideMap(key, base, delta, mk);
    if (JSON.stringify(merged) === JSON.stringify(mergeProjectOverrideMap(key, base, null, mk))) {
      delete patch[key];
    } else {
      patch[key] = machine ? wireProjectOverrideMap(merged, mk, prefix) : merged;
    }
  }
  if (!Object.keys(patch).length) {
    removeOutboxEntryById(entry.id);
    return null;
  }
  const composed: OutboxEntry = { ...entry, params: { ...entry.params, patch } };
  setShared(
    OUTBOX_SHARED_KEY,
    readRpcOutbox().map((item) => (item.id === entry.id ? composed : item))
  );
  return composed;
}

async function dispatchOutboxEntry(
  client: KeepClient,
  queued: OutboxEntry,
  token: number,
  cx: KeepCx | Record<string, unknown> | null
): Promise<boolean> {
  const entry = composeProjectOverrideEntry(queued);
  if (!entry) return true;
  markOutboxDocWrite(entry);
  markOutboxPhase(entry.id, "handed-off");
  try {
    const res = await client.request(entry.method, entry.params, MUTATION_RPC_OPTIONS);
    if (!readRpcOutbox().some((item) => item.id === entry.id)) return false;
    if (!applyOutboxRpcResult(entry, res)) {
      markOutboxPhase(entry.id, "sent-unknown");
      requestResultSnapshot(outboxMachine(entry) ?? null).catch(() => {});
      return true;
    }
    toastArchived(entry);
    removeOutboxEntryById(entry.id);
    return true;
  } catch (error) {
    if (!readRpcOutbox().some((item) => item.id === entry.id)) return false;
    const err = error as MutationRpcError | null;
    const silent = SILENT_OUTBOX_METHODS.has(entry.method) || SILENT_DROP_OUTBOX_ERR_CODES.has(err?.code || "");
    const notWritten = rpcNotWritten(err);
    if (!notWritten && rpcDeliveryUnknown(err)) {
      markOutboxPhase(entry.id, "sent-unknown");
      scheduleOutboxReconcile();
    } else {
      let cancelledSnooze = false;
      if (entry.method.startsWith("settings.")) {
        const cancelled = cancelFailedSettings(readRpcOutbox(), (item) => item.id === entry.id);
        setShared(OUTBOX_SHARED_KEY, cancelled.remaining);
        cancelledSnooze = cancelled.cancelledSnooze;
      } else {
        removeOutboxEntryById(entry.id);
      }
      toastOutboxFailure(
        cancelledSnooze,
        silent
          ? null
          : outboxFailureText(entry, notWritten ? t("toast.notSent") : formatDaemonError(err, outboxMachine(entry)))
      );
      if (!silent && !notWritten && _daemonSyncOwner)
        syncSnapshotFromDaemon(token === _outboxFlushToken ? cx : null).catch(() => {});
    }
    return false;
  } finally {
    if (entry.method.startsWith("settings.")) scheduleSettingsExpiry();
    if (token !== _outboxFlushToken && shared(HEADER_OWNER_SHARED_KEY)) {
      if (_daemonSyncOwner) flushDaemonRpcOutbox().catch(() => {});
      else {
        try {
          run("keep-header.flush_outbox");
        } catch {}
      }
    }
  }
}
let _outboxWakePending = false;
let _outboxWakeResolve: (() => void) | null = null;

function pokeOutboxFlush(): void {
  _outboxWakePending = true;
  const resolve = _outboxWakeResolve;
  _outboxWakeResolve = null;
  resolve?.();
}

function outboxWakeSignal(): Promise<void> {
  if (_outboxWakePending) {
    _outboxWakePending = false;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    _outboxWakeResolve = () => {
      _outboxWakePending = false;
      _outboxWakeResolve = null;
      resolve();
    };
  });
}

export async function flushDaemonRpcOutbox(cx: KeepCx | Record<string, any> | null = null): Promise<number> {
  if (typeof checking === "function" && checking()) return 0;
  if (!_daemonSyncOwner || !_daemonClient?.isConnected()) return 0;
  if (_outboxFlushRunning) {
    pokeOutboxFlush();
    return 0;
  }
  const client = _daemonClient;
  const token = _outboxFlushToken;
  const inFlight = new Set<string>();
  _outboxFlushRunning = true;
  let flushed = 0;
  try {
    while (token === _outboxFlushToken && client.isConnected()) {
      const blocked = new Set(inFlight);
      const earlierMeta = new Set<string>();
      let earlierFleet = false;
      for (const entry of readRpcOutbox()) {
        const core = outboxScopeCore(entry);
        const isSettings = entry.method.startsWith("settings.");
        // A machine drops a value that equals the shared one, so the shared one goes first.
        const waitsForFleet = isSettings && earlierFleet;
        if (isSettings && entry.params.scope === "fleet") earlierFleet = true;
        const rawTab = entry.params.tab_id || entry.params.tabId || null;
        const lane = JSON.stringify([core, rawTab]);
        if (!rawTab) earlierMeta.add(core);
        if (blocked.has(lane)) continue;
        blocked.add(lane);
        if (entry.phase || waitsForFleet || (entry.method === "session.snooze" && earlierMeta.has(core))) continue;
        inFlight.add(lane);
        void dispatchOutboxEntry(client, entry, token, cx)
          .then((ok) => {
            if (ok) flushed++;
            if (token === _outboxFlushToken) cx?.notify?.();
          })
          .catch(() => {})
          .finally(() => {
            inFlight.delete(lane);
            if (token === _outboxFlushToken) pokeOutboxFlush();
          });
      }
      if (!inFlight.size) break;
      await outboxWakeSignal();
    }
  } finally {
    if (token === _outboxFlushToken) _outboxFlushRunning = false;
  }
  return flushed;
}

function shouldDelegateLifecycleRpcToHeader(): boolean {
  if (_daemonSyncOwner) return false;
  if (!isDaemonConnected()) return false;
  if (!shared(HEADER_OWNER_SHARED_KEY)) return false;
  const l = layout() as Record<string, any> | null | undefined;
  return Boolean(findLayoutNode(l?.root || l, "header"));
}

function readRpcActions(): ActionEntry[] {
  const raw = shared(ACTION_QUEUE_SHARED_KEY);
  return Array.isArray(raw) ? raw : [];
}

function enqueueDaemonAction(action: ActionEntry): boolean {
  if (typeof checking === "function" && checking()) return false;
  if (!action?.kind) return false;
  const now = Date.now();
  const prevAll = readRpcActions();
  const stale = prevAll.filter((item) => item && now - (item.createdAt || 0) >= ACTION_STALE_TTL_MS);
  const prev = prevAll.filter((item) => item && now - (item.createdAt || 0) < ACTION_STALE_TTL_MS);
  let next = action.dedupeKey ? prev.filter((item) => item?.dedupeKey !== action.dedupeKey) : [...prev];
  const droppedByCap: ActionEntry[] = [];
  if (next.length >= ACTION_QUEUE_MAX_ENTRIES) {
    const keep = ACTION_QUEUE_MAX_ENTRIES - 1;
    droppedByCap.push(...next.slice(0, Math.max(0, next.length - keep)));
    next = next.slice(-keep);
  }
  next.push({
    ...action,
    id: nextActionId(now),
    createdAt: now,
  });
  setShared(ACTION_QUEUE_SHARED_KEY, next);
  toastNotSent([...stale, ...droppedByCap]);
  try {
    run("keep-header.flush_actions");
  } catch {}
  return true;
}

export async function flushDaemonRpcActions(cx: KeepCx | Record<string, any> | null = null): Promise<number> {
  if (typeof checking === "function" && checking()) return 0;
  if (!_daemonSyncOwner || !_daemonClient || !_daemonClient.isConnected()) return 0;
  const pending = readRpcActions();
  if (pending.length === 0) return 0;
  const now = Date.now();
  const fresh = pending.filter((entry) => entry?.kind && now - (entry.createdAt || 0) < ACTION_STALE_TTL_MS);
  const stale = pending.filter((entry) => !entry?.kind || now - (entry.createdAt || 0) >= ACTION_STALE_TTL_MS);
  const lifecycle = fresh.filter((entry) => entry.kind === "unload" || isResumeAction(entry));
  if (lifecycle.length) writeActionFlight([...readActionFlight(), ...lifecycle]);
  setShared(ACTION_QUEUE_SHARED_KEY, []);
  toastNotSent(stale);
  if (fresh.length === 0) return 0;

  const tasks = fresh.map((entry) => {
    if (entry.kind === "resume") {
      return resumeThread(entry.tabId, entry.fallbackSnapshot || null, {
        ...(entry.opts || {}),
        _delegatedFromUi: true,
      }).catch(() => false);
    }
    if (entry.kind === "unload") {
      return unloadThread(entry.tabId, Boolean(entry.forceAllowActive), { _delegatedFromUi: true }).catch(() => false);
    }
    if (entry.kind === "delete") {
      return deleteThread(entry.tabId, true, { _delegatedFromUi: true }).catch(() => false);
    }
    if (entry.kind === "kill_child") {
      return killChild(entry.tabId, entry.address, { _delegatedFromUi: true }).catch(() => false);
    }
    if (entry.kind === "detach_child") {
      return detachChild(entry.tabId, entry.address, entry.spaceId || null, { _delegatedFromUi: true }).catch(
        () => false
      );
    }
    if (entry.kind === "reattach_child") {
      return reattachThread(entry.tabId, { _delegatedFromUi: true }).catch(() => false);
    }
    if (entry.kind === "compound_shelf") {
      if (entry.action === "pin")
        return Promise.resolve(pinThread(entry.tabId, { _delegatedFromUi: true })).catch(() => false);
      if (entry.action === "unsettle")
        return Promise.resolve(unsettleThread(entry.tabId, { _delegatedFromUi: true })).catch(() => false);
      if (entry.action === "wake")
        return Promise.resolve(wakeThread(entry.tabId, { _delegatedFromUi: true })).catch(() => false);
      if (entry.action === "unarchive")
        return Promise.resolve(unarchiveThread(entry.tabId, { _delegatedFromUi: true })).catch(() => false);
    }
    return Promise.resolve(false);
  });

  await Promise.allSettled(tasks);
  try {
    cx?.notify?.();
  } catch {}
  return fresh.length;
}

const EMPTY_CHILDREN_ROLLUP: ChildrenRollup = {
  total: 0,
  working: 0,
  attention: 0,
  failed: 0,
  done: 0,
  idle: 0,
  highestStatus: "idle",
  hasActive: false,
  hasCrossProject: false,
  items: [],
};

const EMPTY_SESSION_GUARDS: SessionGuards = {
  canArchive: true,
  canAutoUnload: true,
  canAutoSettle: true,
  archiveBlockedReason: null,
  settleNeedsCascadeConfirm: false,
  activeChildCount: 0,
};

function computePrimaryAttentionFromView(view: SessionView): SessionAttention | null {
  if (view.shelf !== "active" && view.shelf !== "pinned") return null;
  const eff = view.effectiveActivity || "idle";
  let activityCand: SessionAttention | null = null;
  if (eff === "pending_approval" || eff === "awaiting_input" || eff === "failed" || eff === "plan_ready") {
    if (view.primaryAttention && view.primaryAttention.kind === eff) {
      activityCand = view.primaryAttention;
    } else {
      activityCand = {
        kind: eff,
        source: "self",
        urgencyRank: ATTENTION_URGENCY_RANKS[eff] ?? 0,
        elevatesInActive: true,
      };
    }
  }
  const wakeCand: SessionAttention | null =
    view.wake?.origin?.kind === "timer_expired" && !view.isWorkingEffective
      ? {
          kind: "woke",
          source: "snooze",
          urgencyRank: ATTENTION_URGENCY_RANKS.woke ?? 3,
          elevatesInActive: true,
          sinceMs: view.wake.wokeAtMs,
        }
      : null;
  if (activityCand && wakeCand) {
    return activityCand.urgencyRank >= wakeCand.urgencyRank ? activityCand : wakeCand;
  }
  return activityCand || wakeCand || null;
}

export function applySessionIntentToView(
  base: SessionView,
  intent: PendingIntent,
  nowMs = Date.now(),
  patchHint?: Record<string, any> | null
): SessionView {
  const next: SessionView = { ...base };
  switch (intent.kind) {
    case "pin": {
      if (intent.pinned) {
        next.shelf = "pinned";
        next.pinnedAt = base.pinnedAt ?? nowMs;
        next.snoozedAt = null;
        next.snoozedUntil = null;
        next.settledAt = null;
        next.settledReason = null;
        next.settledWhileWorking = false;
        next.archivedAt = null;
        next.awaitingChildrenSince = null;
        next.wake = null;
      } else {
        next.pinnedAt = null;
        if (next.shelf === "pinned") next.shelf = "active";
      }
      break;
    }
    case "settle": {
      if (intent.settled) {
        next.shelf = "settled";
        next.settledAt = base.settledAt ?? nowMs;
        next.settledReason = intent.reason ?? "manual";
        next.settledWhileWorking = Boolean(base.isWorkingEffective || isBusyActivity(base.effectiveActivity));
        next.pinnedAt = null;
        next.snoozedAt = null;
        next.snoozedUntil = null;
        next.archivedAt = null;
        next.awaitingChildrenSince = null;
        next.wake = null;
        next.unread = false;
        next.seenTurn = Math.max(base.seenTurn || 0, base.lastTurn || 0);
      } else {
        if (next.shelf === "settled") next.shelf = "active";
        next.settledAt = null;
        next.settledReason = null;
        next.settledWhileWorking = false;
        next.wake = null;
      }
      break;
    }
    case "snooze": {
      next.shelf = "snoozed";
      next.snoozedAt = base.snoozedAt ?? nowMs;
      next.snoozedUntil = intent.untilMs;
      next.pinnedAt = null;
      next.settledAt = null;
      next.settledReason = null;
      next.settledWhileWorking = false;
      next.archivedAt = null;
      next.awaitingChildrenSince = null;
      next.wake = null;
      break;
    }
    case "wake": {
      if (next.shelf === "snoozed" || next.shelf === "settled") next.shelf = "active";
      next.snoozedAt = null;
      next.snoozedUntil = null;
      next.settledAt = null;
      next.settledReason = null;
      next.settledWhileWorking = false;
      next.awaitingChildrenSince = null;
      next.wake = null;
      break;
    }
    case "dismiss_woke": {
      next.wake = null;
      break;
    }
    case "await_children": {
      if (intent.awaiting) {
        next.awaitingChildrenSince = base.awaitingChildrenSince ?? nowMs;
        next.isWorkingEffective = true;
        next.effectiveActivity = "working";
        next.unread = false;
        next.seenTurn = Math.max(base.seenTurn || 0, base.lastTurn || 0);
        next.wake = null;
      } else {
        next.awaitingChildrenSince = null;
        const ownBusy = base.ownActivity === "working" || base.workingLeftAt != null;
        next.isWorkingEffective = ownBusy;
        if (!ownBusy && (base.children?.working || 0) === 0) {
          const ownAct = base.ownActivity || "idle";
          const childHigh = base.children?.highestStatus || "idle";
          next.effectiveActivity = activitySeverity(childHigh) > activitySeverity(ownAct) ? childHigh : ownAct;
        }
      }
      break;
    }
    case "mark_unread": {
      next.unread = Boolean(intent.unread);
      if (intent.seenTurn !== undefined) {
        next.seenTurn = Math.max(base.seenTurn || 0, intent.seenTurn);
      }
      break;
    }
    case "archive": {
      if (intent.archived) {
        next.shelf = "archived";
        next.archivedAt = base.archivedAt ?? nowMs;
        next.settledAt = base.settledAt ?? nowMs;
        next.pinnedAt = null;
        next.snoozedAt = null;
        next.snoozedUntil = null;
        next.awaitingChildrenSince = null;
        next.wake = null;
        next.unread = false;
        next.seenTurn = Math.max(base.seenTurn || 0, base.lastTurn || 0);
      } else {
        if (next.shelf === "archived" || next.shelf === "settled") next.shelf = "active";
        next.archivedAt = null;
        next.settledAt = null;
        next.settledReason = null;
        next.settledWhileWorking = false;
        next.wake = null;
      }
      break;
    }
    case "rename": {
      if (intent.title) {
        next.title = intent.title;
        next.titleSource = "manual";
      } else {
        next.titleSource = "auto";
        if (typeof patchHint?.title === "string" && patchHint.title) next.title = patchHint.title;
      }
      break;
    }
    case "unload": {
      next.unloading = true;
      break;
    }
    case "resume": {
      next.residency = "live";
      break;
    }
    default:
      break;
  }
  next.primaryAttention = computePrimaryAttentionFromView(next);
  next.updatedAt = Math.max(base.updatedAt || 0, nowMs);
  return next;
}

function intentFromOutboxEntry(entry: OutboxEntry): PendingIntent | null {
  if (entry.intent) return entry.intent;
  const p = entry.params || {};
  switch (entry.method) {
    case "session.pin":
      return { kind: "pin", pinned: Boolean(p.pinned) };
    case "session.settle":
      return { kind: "settle", settled: Boolean(p.settled), reason: p.reason ?? null };
    case "session.snooze":
      return { kind: "snooze", untilMs: Number(p.until_ms) || 0 };
    case "session.wake":
      return { kind: "wake" };
    case "session.dismiss_woke":
      return { kind: "dismiss_woke" };
    case "session.await_children":
      return { kind: "await_children", awaiting: Boolean(p.awaiting) };
    case "session.mark_unread":
      return { kind: "mark_unread", unread: Boolean(p.unread) };
    case "session.archive":
      return { kind: "archive", archived: Boolean(p.archived) };
    case "session.rename":
      return { kind: "rename", title: p.title ?? null };
    case "session.delete":
      return { kind: "delete" };
    default:
      return null;
  }
}

/**
 * Pure read-time projection of pending RPC outbox mutations + UI flight hints onto daemon SessionViews.
 * Never mutates shared("keep.state"); dropping an outbox item automatically rolls back UI state.
 */
export function applyPendingIntents(
  rawSessions: Record<string, SessionView> | null | undefined,
  rawProjects: Record<string, ProjectMeta> | null | undefined,
  queue: OutboxEntry[] = [],
  ui: FlightHints | null = null
): { sessions: Record<string, SessionView>; projects: Record<string, ProjectMeta> } {
  const hasQueue = Array.isArray(queue) && queue.length > 0;
  const hasFlight =
    Boolean(ui?.resumingByTab && Object.keys(ui.resumingByTab).length > 0) ||
    Boolean(ui?.unloadingByTab && Object.keys(ui.unloadingByTab).length > 0);
  if (!hasQueue && !hasFlight) {
    return { sessions: rawSessions || {}, projects: rawProjects || {} };
  }
  const sessionsMap: Record<string, SessionView> = cloneSessionsMap(rawSessions);
  const projectsMap: Record<string, any> = cloneShallowMap(rawProjects);

  for (const [tabKey, r] of Object.entries(ui?.resumingByTab || {})) {
    const base = sessionsMap[tabKey];
    if (base) {
      let next: SessionView = {
        ...base,
        ...(r.patch || {}),
        resuming: r,
        checkingResult: r.checkingResult,
      };
      if (r.intent) next = applySessionIntentToView(next, r.intent, r.startedAt || Date.now());
      next.resuming = r;
      next.checkingResult = r.checkingResult;
      sessionsMap[tabKey] = next;
    } else if (r.patch) {
      sessionsMap[tabKey] = {
        ...(r.patch as SessionView),
        id: tabKey,
        resuming: r,
        checkingResult: r.checkingResult,
      };
    }
  }
  for (const [tabKey, u] of Object.entries(ui?.unloadingByTab || {})) {
    const base = sessionsMap[tabKey];
    if (base) {
      sessionsMap[tabKey] = {
        ...base,
        unloading: true,
        checkingResult: u.checkingResult,
      };
    }
  }

  for (const entry of queue || []) {
    if (!entry) continue;
    if ((entry.method === "session.delete" || entry.intent?.kind === "delete") && entry.threadKey) {
      delete sessionsMap[entry.threadKey];
      continue;
    }
    if (entry.threadKey) {
      const existing = sessionsMap[entry.threadKey];
      if (entry.method === "session.mark_seen") {
        if (existing) {
          const pSeen = Number(entry.params?.seen_turn ?? entry.patch?.seenTurn) || 0;
          const nextSeen = Math.max(existing.seenTurn || 0, pSeen);
          sessionsMap[entry.threadKey] = {
            ...existing,
            seenTurn: nextSeen,
            unread: nextSeen >= (existing.lastTurn || 0) ? false : existing.unread,
          };
        }
      } else if (entry.method === "session.ack_dormant_pane") {
        if (existing && entry.patch) {
          sessionsMap[entry.threadKey] = { ...existing, ...entry.patch };
        }
      } else if (existing) {
        const intent = intentFromOutboxEntry(entry);
        if (intent) {
          const applied = applySessionIntentToView(existing, intent, entry.createdAt || Date.now(), entry.patch);
          sessionsMap[entry.threadKey] = entry.patch
            ? { ...applied, ...(entry.patch.title !== undefined ? { title: applied.title } : {}) }
            : applied;
        } else if (entry.patch) {
          sessionsMap[entry.threadKey] = {
            ...existing,
            ...entry.patch,
            updatedAt: Math.max(existing.updatedAt || 0, entry.createdAt || 0),
          };
        }
      }
    }
    if (entry.projectKey) {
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
  return { sessions: sessionsMap, projects: projectsMap };
}

function resolveDaemonTarget(machine: string | null = null): { machine: string } | null {
  const m = typeof machine === "string" ? machine.trim() : "";
  if (!m || m === "local") return null;
  return { machine: m };
}

function remoteScopedTabKey(machine: string | null | undefined, rawTabId: string): string {
  if (!machine || !rawTabId || String(rawTabId).includes("/")) return rawTabId;
  return `${machine}/${rawTabId}`;
}

export function resolveHandoffTabKey(machine: string | null | undefined, rawTabId: string | null | undefined): string {
  const tid = String(rawTabId || "").trim();
  if (!tid || tid.includes("/")) return tid;
  const m = String(machine || "").trim();
  if (!m || m === "local") return tid;
  return remoteScopedTabKey(m, tid);
}

function wireTabIdForMachine(tabId: string, machine: string | null = null): string {
  if (!machine) return tabId;
  return normalizeTabId(tabId);
}

function ensureRpcClient(): KeepClient | null {
  if (typeof checking === "function" && checking()) return null;
  if (_daemonClient && _daemonClient._closed && !_daemonSyncOwner) {
    _daemonClient = null;
  }
  if (!_daemonClient) {
    _daemonClient = new KeepClient({
      clientKind: "herdr-mod-rpc",
      clientName: "herdr-keep",
      subscribeEvents: false,
      autoReconnect: false,
    });
    _daemonClient.onStatus((st) => {
      if (_daemonSyncOwner || !shared("keep.daemonStatus") || st.status === "incompatible") {
        setShared("keep.daemonStatus", st);
      }
    });
  }
  if (!_daemonSyncOwner) touchTransientIdleTimer();
  return _daemonClient;
}

let _activeRpcDispatchCount = 0;
const _rpcIdleWaiters: Array<(ok: boolean) => void> = [];

function notifyRpcIdleWaiters(): void {
  if (_activeRpcDispatchCount > 0 || _rpcIdleWaiters.length === 0) return;
  const waiters = _rpcIdleWaiters.splice(0, _rpcIdleWaiters.length);
  for (const fn of waiters) {
    try {
      fn(true);
    } catch {}
  }
}

function waitForActiveRpcDispatches(timeoutMs = 1500): Promise<boolean> {
  if (_activeRpcDispatchCount <= 0) return Promise.resolve(true);
  if (!hasLiveTimerProvider()) return Promise.resolve(false);
  return new Promise((resolve) => {
    let done = false;
    let cancelTimer: (() => void) | null = null;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      cancelTimer?.();
      const idx = _rpcIdleWaiters.indexOf(finish);
      if (idx >= 0) _rpcIdleWaiters.splice(idx, 1);
      resolve(ok);
    };
    _rpcIdleWaiters.push(finish);
    cancelTimer = scheduleSafeTimer(timeoutMs, () => finish(false), {
      onCancel: () => finish(false),
    });
  });
}

/**
 * Continues on a new timer turn. The host stops a turn after 500 ms, counting every promise job
 * queued in it, so work after a reply needs a turn of its own.
 */
function nextTimerTurn(): Promise<void> {
  if (!hasLiveTimerProvider()) return Promise.resolve();
  return new Promise((resolve) => {
    scheduleSafeTimer(0, resolve, { onCancel: resolve });
  });
}

function forceResetTransientRpcState(): void {
  if (_daemonSyncOwner) return;
  clearTransientIdleTimer();
  _activeRpcDispatchCount = 0;
  notifyRpcIdleWaiters();
  const stale = _daemonClient;
  _daemonClient = null;
  if (stale) {
    stale.disconnect({ keepReconnectFalse: true }).catch(() => {});
  }
}

export async function releaseTransientRpcClient(): Promise<void> {
  if (_daemonSyncOwner || !_daemonClient || hasActiveModTimerEntries()) return;
  const client = _daemonClient;
  if (client) {
    try {
      await waitForActiveRpcDispatches(1500);
      await client.waitForIdle(1500);
      await waitForActiveRpcDispatches(250);
    } catch {}
  }
  if (!_daemonSyncOwner && !hasActiveModTimerEntries() && (!client || _daemonClient === client)) {
    forceResetTransientRpcState();
  }
}

registerTimerDisposeHook(() => {
  const client = _daemonClient;
  if (_daemonSyncOwner || !client || hasActiveModTimerEntries()) return;
  return (
    releaseTransientRpcClient()
      // The release keeps the client when another owner took it over; its read loop then outlives this view.
      .then(() => (client._closed ? client.whenReadLoopEnds() : undefined))
      .catch(() => {})
  );
});

function recheckTransientResults(): void {
  if (_daemonSyncOwner || shared(HEADER_OWNER_SHARED_KEY)) return;
  const machines = new Set<string | null>();
  for (const entry of readActionFlight()) {
    if (entry.phase === "sent-unknown") machines.add(entry.machine);
  }
  for (const machine of machines) void requestResultSnapshot(machine, true);
}

registerTimerMountHook(() => {
  if (!_daemonSyncOwner) {
    forceResetTransientRpcState();
    recheckTransientResults();
  }
});

async function sendDaemonRpc<T = any>(
  fn: (client: KeepClient) => Promise<T>,
  opts: { _autoStartRetried?: boolean; shouldSend?: () => boolean } = {}
): Promise<T | null> {
  if (typeof checking === "function" && checking()) return null;
  const checkShouldSend = () => {
    if (opts?.shouldSend && !opts.shouldSend()) {
      const abortErr = new KeepClientError("aborted", "RPC aborted");
      (abortErr as any).notSent = true;
      throw abortErr;
    }
  };
  checkShouldSend();
  const client = ensureRpcClient();
  if (!client) return null;
  if (!_daemonSyncOwner) touchTransientIdleTimer();
  _activeRpcDispatchCount++;
  try {
    if (client !== _daemonClient || client._closed) return null;
    try {
      checkShouldSend();
      return await fn(client);
    } catch (err: any) {
      if (
        !opts?._autoStartRetried &&
        (err?.code === "daemon_offline" || err?.code === "connect_failed") &&
        client === _daemonClient &&
        !client._closed &&
        !(typeof checking === "function" && checking())
      ) {
        checkShouldSend();
        const started = await maybeAutoStartLocalDaemon({ session: client.session });
        checkShouldSend();
        if (started && client === _daemonClient && !client._closed) {
          await client.reconnect().catch(() => {});
          checkShouldSend();
          if (client === _daemonClient && !client._closed) {
            return await fn(client);
          }
        }
      }
      throw err;
    }
  } finally {
    _activeRpcDispatchCount = Math.max(0, _activeRpcDispatchCount - 1);
    notifyRpcIdleWaiters();
    if (!_daemonSyncOwner) touchTransientIdleTimer();
  }
}

export function getDaemonClient(): KeepClient | null {
  return ensureRpcClient();
}

export function getDaemonStatus(): KeepClientStatusInfo {
  const snap = getActiveFrameSnapshot();
  if (snap && "daemonStatus" in snap.core) return snap.core.daemonStatus;
  const res =
    (shared("keep.daemonStatus") as KeepClientStatusInfo | null) ||
    ({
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
    } as KeepClientStatusInfo);
  if (snap) snap.core.daemonStatus = res;
  return res;
}

export function isDaemonConnected(): boolean {
  return getDaemonStatus().status === "connected" || _daemonClient?.getStatus?.()?.status === "connected";
}

export function getDaemonPeers(): DaemonPeer[] {
  const snap = getActiveFrameSnapshot();
  if (snap && "daemonPeers" in snap.core) return snap.core.daemonPeers;
  const p = shared("keep.daemonPeers");
  const res = Array.isArray(p) ? p : [];
  if (snap) snap.core.daemonPeers = res;
  return res;
}

export function daemonPeersSignature(peers: any[]): string {
  return (Array.isArray(peers) ? peers : [])
    .map(
      (p) =>
        `${p?.core_id || ""}:${p?.name || ""}:${p?.state || ""}:${p?.error_code || ""}:${p?.protocol_mismatch ? 1 : 0}`
    )
    .join(",");
}

function mergeSyncedSettingsIntoShared(
  localSynced: Record<string, any> | null,
  remoteMachineSettings: Record<string, any> | null = null,
  remoteEffective: Record<string, any> | null = null,
  localOverrides: Record<string, any> | null = null,
  fleetSettings: Record<string, any> | null = null,
  remoteV2Peers: Record<string, boolean> | null = null
): void {
  const curSettings = mergeSettings(shared("keep.settings"));
  const localPrefs = pickKeys(curSettings, LOCAL_ONLY_PREF_KEYS);
  const baseSynced = pickKeys(
    localSynced ?? (shared("keep.syncedSettings") as KeepSettings | null),
    SYNCED_SETTINGS_KEYS
  );
  if (localOverrides && typeof localOverrides === "object") {
    setShared("keep.localSettingsOverrides", pickKeys(localOverrides, SYNCED_SETTINGS_KEYS));
  }
  if (remoteV2Peers && typeof remoteV2Peers === "object") {
    const prevV2 = (shared("keep.remoteV2Peers") as Record<string, boolean> | null) || {};
    setShared("keep.remoteV2Peers", { ...prevV2, ...remoteV2Peers });
  }
  const nextMachineSettings = {
    ...(curSettings.machineSettings || {}),
    ...(remoteMachineSettings || {}),
  };
  let nextEff = (shared("keep.remoteMachineEffective") as Record<string, any> | null) || {};
  let effChanged = false;
  if (remoteEffective && typeof remoteEffective === "object") {
    nextEff = { ...nextEff, ...remoteEffective };
    effChanged = true;
  }
  if (fleetSettings && typeof fleetSettings === "object") {
    const prevFleet = (shared("keep.fleetSettings") as Record<string, any> | null) || {};
    const nextFleet = pickKeys(fleetSettings, FLEET_SYNCED_KEY_SET);
    setShared("keep.fleetSettings", nextFleet);
    const clearedKeys = Object.keys(prevFleet).filter((k) => prevFleet[k] !== undefined && nextFleet[k] === undefined);
    if (clearedKeys.length > 0 && Object.keys(nextEff).length > 0) {
      const cleanedEff: Record<string, any> = { ...nextEff };
      for (const [pmk, peerMap] of Object.entries(cleanedEff)) {
        if (!peerMap || typeof peerMap !== "object") continue;
        const peerOv = nextMachineSettings?.[pmk];
        let copy: Record<string, any> | null = null;
        for (const ck of clearedKeys) {
          if (Object.hasOwn(peerMap, ck) && peerOv?.[ck] === undefined) {
            const nextPeerMap: Record<string, any> = copy ?? { ...peerMap };
            delete nextPeerMap[ck];
            copy = nextPeerMap;
          }
        }
        if (copy) {
          cleanedEff[pmk] = copy;
          effChanged = true;
        }
      }
      nextEff = cleanedEff;
    }
  }
  if (effChanged) {
    setShared("keep.remoteMachineEffective", nextEff);
  }
  setShared("keep.syncedSettings", baseSynced);
  const merged = mergeSettings({
    ...curSettings,
    ...baseSynced,
    ...localPrefs,
    machineSettings: nextMachineSettings,
  });
  setShared("keep.settings", merged);
}

/**
 * Seqs compare only within one sequence history. A snapshot that names a different `history`
 * (the hub saw the peer's store start over, or the hub restarted) drops the watermark. Without a
 * name (patches, and replies forwarded straight from the peer) the history is unknown and the
 * seq comparison stands; the hub replays patches only after the snapshot of their history.
 */
function snapshotHistory(mSnap: Record<string, any>): string | undefined {
  return typeof mSnap.history === "string" ? mSnap.history : undefined;
}

function peerWireProtocolVersion(peer: Record<string, any> | null | undefined): number | null {
  const ver = peer?.protocol_version ?? peer?.protocolVersion;
  return typeof ver === "number" ? ver : null;
}

function syncRemoteV2PeersFromList(peers: unknown): void {
  if (!Array.isArray(peers)) return;
  const prevV2 = (shared("keep.remoteV2Peers") as Record<string, boolean> | null) || {};
  let nextV2: Record<string, boolean> | null = null;
  for (const peer of peers) {
    const pName = typeof peer?.name === "string" ? peer.name.trim() : "";
    const ver = peerWireProtocolVersion(peer);
    if (!pName || ver === null) continue;
    const mk = normalizeMachineKey(pName);
    const isV2 = ver >= 2;
    if (prevV2[mk] !== isV2) {
      if (!nextV2) nextV2 = { ...prevV2 };
      nextV2[mk] = isV2;
    }
  }
  if (nextV2) setShared("keep.remoteV2Peers", nextV2);
}

/** See `snapshotHistory`: `history` undefined means unknown. */
function settingsPacketPredatesAck(machine: string | null, seq: number, history?: string | null): boolean {
  // An RPC ACK can arrive before an older settings event; don't move the general state cursor.
  const acknowledged = _settingsAckSeqByMachine.get(machine);
  if (!acknowledged) return false;
  if (history !== undefined && history !== acknowledged.history) {
    _settingsAckSeqByMachine.delete(machine);
    return false;
  }
  return Number.isFinite(seq) && seq < acknowledged.seq;
}

function applySyncedMachineSettings(
  machine: string | null,
  values: Record<string, unknown>,
  overrides: Record<string, unknown> | null | undefined,
  fleetSettings?: Record<string, unknown> | null,
  peerSupportsFleet: boolean | null = null
): void {
  if (!machine) {
    mergeSyncedSettingsIntoShared(
      values,
      null,
      null,
      overrides && typeof overrides === "object" ? (overrides as Record<string, any>) : null,
      fleetSettings && typeof fleetSettings === "object" ? (fleetSettings as Record<string, any>) : null
    );
    return;
  }
  const mk = normalizeMachineKey(machine);
  const effective = aliasProjectKeysInSettingsObj(values, mk);
  const sparse = aliasProjectKeysInSettingsObj(overrides, mk) ?? effective;
  // Never overwrite local hub keep.fleetSettings from a remote peer's packet; track explicit v2 protocol support only.
  let remoteV2: Record<string, boolean> | null = null;
  if (peerSupportsFleet !== null) {
    remoteV2 = { [mk]: peerSupportsFleet };
  } else {
    const peerInfo = getDaemonPeers().find((p) => p?.name && normalizeMachineKey(p.name) === mk);
    const wireVer = peerWireProtocolVersion(peerInfo);
    if (wireVer !== null) {
      remoteV2 = { [mk]: wireVer >= 2 };
    }
  }
  mergeSyncedSettingsIntoShared(
    (shared("keep.syncedSettings") as KeepSettings | null) || {},
    { [mk]: pickKeys(sparse, MACHINE_OVERRIDE_KEYS) },
    { [mk]: effective },
    null,
    null,
    remoteV2
  );
}

function syncPendingDeletedTabsForHost(mAlias: string | null, deletedTabsArr: unknown, liveKeys: Set<string>): void {
  const prefix = mAlias ? `${mAlias}/` : null;
  const incoming = new Set<string>();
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
  publishPendingDeletedTabs();
}

export function isTabPendingDeletion(tabId: string | null | undefined): boolean {
  if (!tabId) return false;
  if (_pendingDeletedTabs.has(tabId)) return true;
  const snap = getActiveFrameSnapshot();
  let rec: Record<string, boolean> | null | undefined;
  if (snap && "pendingDeletedRec" in snap.core) {
    rec = snap.core.pendingDeletedRec;
  } else {
    rec = shared("keep.pendingDeletedTabs") as Record<string, boolean> | null | undefined;
    if (snap) snap.core.pendingDeletedRec = rec;
  }
  return Boolean(rec?.[tabId]);
}

export function sweepUiFlightHints(): void {
  const liveTabs = new Set<string>();
  for (const sp of spaces()) {
    for (const tb of sp.tabs || []) liveTabs.add(tb.id);
  }
  let delChanged = false;
  for (const delId of [..._pendingDeletedTabs]) {
    if (!liveTabs.has(delId)) {
      _pendingDeletedTabs.delete(delId);
      delChanged = true;
    }
  }
  if (delChanged) publishPendingDeletedTabs();
}

function isNonEmptySnapStr(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

function isPlaceholderSnapTitle(title: unknown, spaceName = ""): boolean {
  if (!isNonEmptySnapStr(title)) return true;
  const trimmed = title.trim();
  if (/^Thread(\s+\d+)?$/i.test(trimmed) || trimmed === "No project") return true;
  if (isNonEmptySnapStr(spaceName) && trimmed === spaceName.trim()) return true;
  return false;
}

function mergeDormantSnapshots(
  primary: Partial<DormantSnapshot> | null | undefined,
  fallback: Partial<DormantSnapshot> | null | undefined,
  fallbackTitle = "Thread",
  spaceName = ""
): DormantSnapshot {
  const p: Record<string, any> = primary && typeof primary === "object" ? primary : {};
  const f: Record<string, any> = fallback && typeof fallback === "object" ? fallback : {};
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
  const pTranscriptId = isNonEmptySnapStr(p.transcriptId) ? p.transcriptId : "";
  const fTranscriptId = isNonEmptySnapStr(f.transcriptId) ? f.transcriptId : "";
  const pTranscriptFile = isNonEmptySnapStr(p.transcriptFile) ? p.transcriptFile : "";
  const fTranscriptFile = isNonEmptySnapStr(f.transcriptFile) ? f.transcriptFile : "";
  const pIsDowngradedShell = (!isNonEmptySnapStr(p.agent) || p.agent === "shell") && !pTranscriptId;
  const fIsRichAgent = (isNonEmptySnapStr(f.agent) && f.agent !== "shell") || Boolean(fTranscriptId);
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
    transcriptId: pTranscriptId || fTranscriptId || "",
    transcriptFile: pTranscriptFile || fTranscriptFile || "",
    transcriptFileExists: Boolean(
      pTranscriptFile
        ? p.transcriptFileExists
        : fTranscriptFile
          ? f.transcriptFileExists
          : p.transcriptFileExists || f.transcriptFileExists
    ),
    cwd: isNonEmptySnapStr(p.cwd) ? p.cwd : isNonEmptySnapStr(f.cwd) ? f.cwd : "",
    branch: isNonEmptySnapStr(p.branch) ? p.branch : isNonEmptySnapStr(f.branch) ? f.branch : null,
    isScratch: Boolean(p.isScratch ?? f.isScratch),
    title,
    capturedAt: p.capturedAt || f.capturedAt || Date.now(),
    previewLines: (pLines.length > 0 ? pLines : fLines)
      .slice(-DORMANT_PREVIEW_LINES)
      .map((l) => stripAnsiAndControls(l)),
  };
}

function normalizeDeletedProjectKey(rawKey: unknown, mAlias: string | null): string {
  const s = String(rawKey || "").trim();
  if (!s) return s;
  return mAlias && s.startsWith("local::") ? `${mAlias}::${s.slice(7)}` : s;
}

function compactSessionSnapshot(snap: any): SessionSnapshot | null {
  if (!snap || typeof snap !== "object") return snap ?? null;
  if (!("secondaryPanes" in snap) && !("paneLayout" in snap)) return snap;
  const { secondaryPanes: _sp, paneLayout: _pl, ...rest } = snap;
  return rest as SessionSnapshot;
}

/**
 * The machine of a sub-agent on a peer's thread when this app cannot tell which machine it is. It is
 * never a machine name, so a request sent to it fails instead of reaching another machine.
 */
export const UNRESOLVED_MACHINE = "?";

/**
 * Where a child runs and its address here. Its thread's Core names the machine, so for a thread on
 * this machine the name is ours. Another Core's name can belong to a different machine here, so only
 * the core id leads from it to ours; without a match the machine stays unresolved.
 */
function locateChild(
  wireAddress: string,
  coreId: string | null | undefined,
  threadMachine: string | null
): { machine: string | null; address: string } {
  const slash = wireAddress.indexOf("/");
  if (slash <= 0) return { machine: threadMachine, address: remoteScopedTabKey(threadMachine, wireAddress) };
  const prefix = wireAddress.slice(0, slash);
  const id = wireAddress.slice(slash + 1);
  // Core uses the id as the name of a machine that has none.
  const core = coreId || prefix;
  if (core === _lastSyncedLocalCoreId || core === _daemonClient?.statusInfo?.localCoreId) {
    return { machine: null, address: id };
  }
  const known = getDaemonPeers()
    .find((p) => p?.core_id === core)
    ?.name?.trim();
  const machine = known || (threadMachine ? null : prefix);
  if (machine) return { machine, address: `${machine}/${id}` };
  return { machine: UNRESOLVED_MACHINE, address: `${unresolvedChildPrefix(threadMachine)}${wireAddress}` };
}

/**
 * Key of a child on an unresolved machine, before its wire address. Core allows only `a-z 0-9 - _ .`
 * in machine names and ids, so the key equals no terminal address. Only this app may see it.
 */
function unresolvedChildPrefix(threadMachine: string | null): string {
  return `${UNRESOLVED_MACHINE}/${threadMachine}/`;
}

function isUnresolvedChildKey(address: string): boolean {
  return address.startsWith(`${UNRESOLVED_MACHINE}/`);
}

function normalizeChildAgentView(child: ChildAgentView, threadMachine: string | null): ChildAgentView {
  if (!child) return child;
  const wireAddress = child.wireAddress ?? child.address;
  const rootTabId = remoteScopedTabKey(threadMachine, child.rootTabId);
  return { ...child, ...locateChild(wireAddress, child.coreId, threadMachine), wireAddress, rootTabId };
}

/** Stores the peer list, which also names the machines of children that run on other machines. */
function publishDaemonPeers(peers: DaemonPeer[]): void {
  setShared("keep.daemonPeers", peers);
  const moved: Record<string, SessionView> = {};
  for (const [key, view] of Object.entries(rawDomainState().sessions || {})) {
    const slash = key.indexOf("/");
    const threadMachine = slash > 0 ? key.slice(0, slash) : null;
    const addresses = new Map<string, string>();
    const relocate = (child: ChildAgentView): ChildAgentView => {
      const next = normalizeChildAgentView(child, threadMachine);
      if (next?.address === child?.address && next?.machine === child?.machine) return child;
      addresses.set(child.address, next.address);
      return next;
    };
    const items = (view?.children?.items || []).map(relocate);
    const recentFailedChildren = (view?.recentFailedChildren || []).map(relocate);
    if (addresses.size === 0) continue;
    const attn = view.primaryAttention;
    const childAddress = attn?.childAddress ? addresses.get(attn.childAddress) : null;
    moved[key] = {
      ...view,
      children: { ...view.children, items },
      recentFailedChildren,
      primaryAttention: attn && childAddress ? { ...attn, childAddress } : attn,
    };
  }
  if (Object.keys(moved).length === 0) return;
  mutateState((d) => {
    Object.assign(d.sessions, moved);
  });
}

function normalizeSessionView(
  raw: any,
  isLocal: boolean,
  mAlias: string | null,
  fallbackId?: string | null
): SessionView | null {
  if (!raw || typeof raw !== "object") return null;
  const rawId = String(raw.id || fallbackId || "").trim();
  if (!rawId) return null;
  const threadMachine = isLocal ? null : mAlias;
  const tabKey = isLocal ? rawId : remoteScopedTabKey(mAlias, rawId);
  const baseSnap = compactSessionSnapshot(raw.snapshot);
  const snapObj = baseSnap
    ? { ...baseSnap, machine: isLocal ? (baseSnap.machine ?? null) : (baseSnap.machine ?? mAlias) }
    : (baseSnap ?? null);
  const childrenSrc = raw.children && typeof raw.children === "object" ? raw.children : EMPTY_CHILDREN_ROLLUP;
  const normItems = Array.isArray(childrenSrc.items)
    ? childrenSrc.items.map((child: ChildAgentView) => normalizeChildAgentView(child, threadMachine))
    : [];
  const normFailed = Array.isArray(raw.recentFailedChildren)
    ? raw.recentFailedChildren.map((child: ChildAgentView) => normalizeChildAgentView(child, threadMachine))
    : [];
  const rawAttn = raw.primaryAttention && typeof raw.primaryAttention === "object" ? raw.primaryAttention : null;
  const attnChildAddress = rawAttn?.childAddress;
  const attnChild = attnChildAddress
    ? [...normItems, ...normFailed].find((c) => c?.wireAddress === attnChildAddress)
    : null;
  const normAttn: SessionAttention | null = rawAttn
    ? {
        ...rawAttn,
        ...(attnChildAddress
          ? { childAddress: attnChild?.address ?? locateChild(attnChildAddress, null, threadMachine).address }
          : {}),
      }
    : null;
  return {
    ...raw,
    id: tabKey,
    spaceId: raw.spaceId || "",
    machine: isLocal ? (raw.machine ?? null) : (raw.machine ?? mAlias),
    title: raw.title || "",
    titleSource: raw.titleSource === "manual" ? "manual" : "auto",
    jsonlTitle: raw.jsonlTitle || "",
    shelf: raw.shelf || "active",
    residency: raw.residency === "unloaded" ? "unloaded" : "live",
    settledWhileWorking: Boolean(raw.settledWhileWorking),
    ownActivity: raw.ownActivity || "idle",
    effectiveActivity: raw.effectiveActivity || "idle",
    isWorkingEffective: Boolean(raw.isWorkingEffective),
    hasBusyPane: Boolean(raw.hasBusyPane),
    awaitingChildrenSince: raw.awaitingChildrenSince ?? null,
    wake: raw.wake ?? null,
    unread: Boolean(raw.unread),
    seenTurn: Number(raw.seenTurn) || 0,
    lastTurn: Number(raw.lastTurn) || 0,
    turnStarts: Number(raw.turnStarts) || 0,
    primaryAttention: normAttn,
    createdAt: Number(raw.createdAt) || 0,
    updatedAt: Number(raw.updatedAt) || 0,
    lastActivityAt: Number(raw.lastActivityAt) || 0,
    snapshot: snapObj,
    children: { ...EMPTY_CHILDREN_ROLLUP, ...childrenSrc, items: normItems },
    recentFailedChildren: normFailed,
    guards:
      raw.guards && typeof raw.guards === "object" ? { ...EMPTY_SESSION_GUARDS, ...raw.guards } : EMPTY_SESSION_GUARDS,
    handoffLineage: raw.handoffLineage ?? null,
    handoffBanner: raw.handoffBanner ?? null,
    ...(raw.detachedTerminal && threadMachine
      ? { detachedTerminal: remoteScopedTabKey(threadMachine, raw.detachedTerminal) }
      : {}),
  };
}

function resolveEventHost(ev: Record<string, any>): { isLocal: boolean; mAlias: string | null } {
  const data = ev?.data || {};
  const knownLocalIds = new Set([_lastSyncedLocalCoreId, _daemonClient?.statusInfo?.localCoreId].filter(Boolean));
  const peerAlias =
    data.machine == null && ev?.core_id && !knownLocalIds.has(ev.core_id)
      ? getDaemonPeers()
          .find((p) => p?.core_id === ev.core_id)
          ?.name?.trim() || null
      : null;
  const isLocal =
    data.machine == null && !peerAlias && (!ev?.core_id || knownLocalIds.size === 0 || knownLocalIds.has(ev.core_id));
  const mAlias: string | null = isLocal
    ? null
    : (typeof data.machine === "string" && data.machine.trim() ? data.machine.trim() : peerAlias) || null;
  return { isLocal, mAlias };
}

/** A `liveEpoch` below this is from an older daemon, which counts from zero at every start. */
const CLOCK_LIVE_EPOCH_MIN = 1e12;

/** Negative when `a` was built before `b`; 0 when they are equal or cannot be ordered. */
function compareSessionViews(a: SessionView, b: SessionView): number {
  const byRevision = (a.revision || 0) - (b.revision || 0);
  if (byRevision !== 0) return byRevision;
  const [epochA, epochB] = [a.liveEpoch || 0, b.liveEpoch || 0];
  return Math.min(epochA, epochB) < CLOCK_LIVE_EPOCH_MIN ? 0 : epochA - epochB;
}

/**
 * Whether what this window holds is newer than `view`. Events, state reads and RPC replies arrive in no
 * fixed order. Creating a session always has a `seq`, so a view without one cannot bring a deleted tab back.
 */
function isStaleSessionView(tabKey: string, view: SessionView, sequenced = false): boolean {
  const held = rawDomainState().sessions?.[tabKey];
  return held ? compareSessionViews(view, held) < 0 : !sequenced && _pendingDeletedTabs.has(tabKey);
}

function applySessionUpsertedEvent(ev: Record<string, any>): void {
  const data = ev?.data || {};
  const { isLocal, mAlias } = resolveEventHost(ev);
  if (!isLocal && !mAlias) return;
  const norm = normalizeSessionView(data.session, isLocal, mAlias);
  if (!norm?.id) return;
  const cid = ev?.core_id || data.core_id || null;
  const seq = Number.isFinite(ev?.seq) ? ev.seq : Number.isFinite(data.seq) ? data.seq : null;
  if (cid && Number.isFinite(seq)) _lastSeqByCore.set(cid, seq);
  _syncedMachines.add(mAlias || "local");

  const tabKey = norm.id;
  const prevSession = rawDomainState().sessions?.[tabKey] || getState().sessions?.[tabKey] || null;
  if (isStaleSessionView(tabKey, norm, seq != null)) {
    reconcileSentUnknown(mAlias, { kind: "session", key: tabKey });
    return;
  }
  if (norm.residency === "unloaded" || norm.shelf === "settled") {
    markKeepDocWrite({ machine: mAlias });
  }
  mutateState((d) => {
    d.sessions[tabKey] = norm;
    if (_pendingDeletedTabs.delete(tabKey)) publishPendingDeletedTabs();
  });

  const wasUnloaded = prevSession?.residency === "unloaded";
  const isUnloaded = norm.residency === "unloaded";
  const curSpaces = typeof spaces === "function" ? spaces() : [];
  const curPanes = typeof panes === "function" ? panes() : [];
  const curTerms = typeof terminals === "function" ? terminals() : [];
  const curFocused = typeof focused === "function" ? focused() : null;
  if (!wasUnloaded && isUnloaded) {
    if (shouldRetainFocusForTransition(tabKey, curFocused, curSpaces, curPanes, curTerms)) {
      armFocusRetain(tabKey, "unload");
    }
  } else if (wasUnloaded && !isUnloaded) {
    if (shouldRetainFocusForTransition(tabKey, curFocused, curSpaces, curPanes, curTerms)) {
      armFocusRetain(tabKey, "resume");
    }
  }
  reconcileSentUnknown(mAlias, { kind: "session", key: tabKey });
}

function applySessionRemovedEvent(ev: Record<string, any>): void {
  const data = ev?.data || {};
  const { isLocal, mAlias } = resolveEventHost(ev);
  if (!isLocal && !mAlias) return;
  const rawTabId = String(data.tab_id || data.tabId || "").trim();
  if (!rawTabId) return;
  const cid = ev?.core_id || data.core_id || null;
  const seq = Number.isFinite(ev?.seq) ? ev.seq : Number.isFinite(data.seq) ? data.seq : null;
  // Every deletion has a seq. The daemon repeats it without one later, when the tab id can be in use again.
  // A session that a peer lost without a deletion comes as a `state.snapshot`.
  if (seq == null) return;
  if (cid) _lastSeqByCore.set(cid, seq);
  _syncedMachines.add(mAlias || "local");

  const tabKey = isLocal ? rawTabId : remoteScopedTabKey(mAlias, rawTabId);
  markKeepDocWrite({ machine: mAlias });
  mutateState((d) => {
    delete d.sessions[tabKey];
    _pendingDeletedTabs.add(tabKey);
    publishPendingDeletedTabs();
  });
  clearFocusRetain(tabKey);
  if (getUi().viewingSettledTab === tabKey) {
    mutateUi((u) => {
      if (u.viewingSettledTab === tabKey) u.viewingSettledTab = null;
    });
  }
  reconcileSentUnknown(mAlias, { kind: "session", key: tabKey });
}

function applyServerFullSnapshot(snapRes: Record<string, any> | null | undefined, readAt: number): void {
  if (!snapRes || typeof snapRes !== "object") return;
  if (Array.isArray(snapRes.peers)) {
    publishDaemonPeers(snapRes.peers);
  }
  if (!snapRes.machines || typeof snapRes.machines !== "object") return;
  const localCoreId = snapRes.local_core_id || _daemonClient?.statusInfo?.localCoreId || null;
  if (localCoreId) _lastSyncedLocalCoreId = localCoreId;
  const machinesMap = (snapRes.machines || {}) as Record<string, any>;
  const mergedProjects: Record<string, ProjectMeta> = {};
  const mergedSessions: Record<string, SessionView> = {};
  const mergedGit: Record<string, any> = {};
  const mergedPr: Record<string, any> = {};
  const deletedProjectKeys = new Set<string>();
  let mergedMachines: any[] | null = null;
  let mergedCleanup: Record<string, any> | null = null;
  const mergedCleanupByMachine: Record<string, any> = {};
  let syncedLocal: Record<string, any> | null = null;
  let localOverrides: Record<string, any> | null = null;
  let localFleet: Record<string, any> | null = null;
  const remoteMachineSettings: Record<string, any> = {};
  const remoteMachineEffective: Record<string, any> = {};
  const remoteV2Peers: Record<string, boolean> = {};

  const coveredRemoteAliases = new Set<string>();

  for (const [cid, mSnap] of Object.entries(machinesMap)) {
    if (!mSnap || typeof mSnap !== "object") continue;
    const isLocal = cid === localCoreId || mSnap.machine == null;
    const mAlias: string | null = isLocal ? null : mSnap.machine || null;
    if (mAlias) coveredRemoteAliases.add(mAlias);
    if (Number.isFinite(mSnap.head_seq)) {
      _lastSeqByCore.set(cid, mSnap.head_seq);
    }

    for (const delK of Array.isArray(mSnap.deleted_projects) ? mSnap.deleted_projects : []) {
      const k = normalizeDeletedProjectKey(delK, mAlias);
      if (k) deletedProjectKeys.add(k);
    }

    for (const pRec of Object.values((mSnap.projects || {}) as Record<string, any>)) {
      if (!pRec?.folder) continue;
      const pm = isLocal ? null : pRec.machine || mAlias;
      const pKey = projectStorageKey(pm, pRec.folder);
      mergedProjects[pKey] = { ...pRec, key: pKey, machine: pm };
    }

    const hostSessionKeys = new Set<string>();
    for (const [rawId, rawView] of Object.entries((mSnap.sessions || {}) as Record<string, any>)) {
      const norm = normalizeSessionView(rawView, isLocal, mAlias, rawId);
      if (!norm) continue;
      mergedSessions[norm.id] = norm;
      hostSessionKeys.add(norm.id);
    }
    syncPendingDeletedTabsForHost(mAlias, mSnap.deleted_tabs, hostSessionKeys);

    for (const gRec of Object.values((mSnap.git_cache || {}) as Record<string, any>)) {
      if (!gRec?.cwd) continue;
      const gm = isLocal ? null : (gRec.machine ?? mAlias);
      mergedGit[locKey(gm, gRec.cwd)] = { ...gRec, machine: gm };
    }

    for (const prRec of Object.values((mSnap.pr_cache || {}) as Record<string, any>)) {
      if (!prRec?.root || !prRec?.branch) continue;
      const prm = isLocal ? null : (prRec.machine ?? mAlias);
      mergedPr[prCacheKey(prm, prRec.root, prRec.branch)] = { ...prRec, machine: prm };
    }
    const history = snapshotHistory(mSnap);
    if (isLocal) {
      if (!settingsPacketPredatesAck(null, mSnap.head_seq, history)) {
        syncedLocal = mSnap.settings || {};
        if (mSnap.settings_overrides && typeof mSnap.settings_overrides === "object") {
          localOverrides = mSnap.settings_overrides;
        }
        localFleet = mSnap.fleet_settings && typeof mSnap.fleet_settings === "object" ? mSnap.fleet_settings : {};
      }
      if (history !== undefined) _settingsHistoryByMachine.set(null, history);
      if (Array.isArray(mSnap.machines)) mergedMachines = mSnap.machines;
      if (mSnap.cleanup && typeof mSnap.cleanup === "object") {
        mergedCleanup = mSnap.cleanup;
        mergedCleanupByMachine[normalizeMachineKey(null)] = { ...mSnap.cleanup };
      }
    } else if (
      mAlias &&
      mSnap.settings &&
      typeof mSnap.settings === "object" &&
      !settingsPacketPredatesAck(mAlias, mSnap.head_seq, history)
    ) {
      const mk = normalizeMachineKey(mAlias);
      const effAliased = aliasProjectKeysInSettingsObj(mSnap.settings, mk);
      remoteMachineEffective[mk] = effAliased;
      const ovSrc =
        mSnap.settings_overrides && typeof mSnap.settings_overrides === "object"
          ? aliasProjectKeysInSettingsObj(mSnap.settings_overrides, mk)
          : effAliased;
      remoteMachineSettings[mk] = pickKeys(ovSrc, MACHINE_OVERRIDE_KEYS);
    }
    if (!isLocal && mAlias && mSnap.cleanup && typeof mSnap.cleanup === "object") {
      mergedCleanupByMachine[normalizeMachineKey(mAlias)] = { ...mSnap.cleanup };
    }
    if (mAlias && history !== undefined) _settingsHistoryByMachine.set(mAlias, history);
  }

  const pendingRemoteAliases = new Set<string>();
  if (Array.isArray(snapRes.peers)) {
    for (const peer of snapRes.peers) {
      const pName = typeof peer?.name === "string" ? peer.name.trim() : "";
      if (!pName) continue;
      const wireVer = peerWireProtocolVersion(peer);
      if (wireVer !== null) {
        remoteV2Peers[normalizeMachineKey(pName)] = wireVer >= 2;
      }
      if (coveredRemoteAliases.has(pName) || peer?.protocol_mismatch) continue;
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

  const prevUnloadedMap = snapshotUnloadedMap(rawDomainState().sessions);
  mutateState((d) => {
    if (pendingRemoteAliases.size > 0) {
      for (const [k, v] of Object.entries(d.projects || {})) {
        if (v?.machine && pendingRemoteAliases.has(v.machine) && !mergedProjects[k] && !deletedProjectKeys.has(k)) {
          mergedProjects[k] = { ...v };
        }
      }
      for (const [k, v] of Object.entries(d.sessions || {})) {
        const slashIdx = k.indexOf("/");
        const aliasFromKey = slashIdx > 0 ? k.slice(0, slashIdx) : null;
        const alias = v?.machine || v?.snapshot?.machine || aliasFromKey;
        if (alias && pendingRemoteAliases.has(alias) && !mergedSessions[k] && !_pendingDeletedTabs.has(k)) {
          mergedSessions[k] = v.snapshot ? { ...v, snapshot: { ...v.snapshot } } : { ...v };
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
      for (const alias of pendingRemoteAliases) {
        const mk = normalizeMachineKey(alias);
        if (d.cleanupByMachine?.[mk] && !mergedCleanupByMachine[mk]) {
          mergedCleanupByMachine[mk] = { ...d.cleanupByMachine[mk] };
        }
      }
    }
    d.projects = mergedProjects;
    d.sessions = mergedSessions;
    d.gitCache = mergedGit;
    d.prCache = mergedPr;
    if (mergedMachines) d.machines = mergedMachines;
    if (mergedCleanup) d.cleanup = { ...d.cleanup, ...mergedCleanup };
    d.cleanupByMachine = { ...(d.cleanupByMachine || {}), ...mergedCleanupByMachine };
  });
  retainFocusForUnloadedTransitions(prevUnloadedMap, mergedSessions);
  for (const [cid, mSnap] of Object.entries(machinesMap)) {
    if (!mSnap || typeof mSnap !== "object") continue;
    const owner = cid === localCoreId ? null : (mSnap.machine ?? null);
    applyListedHandoffs(owner, mSnap.active_handoffs, owner === null || hubFollowsPeerHandoffs(), readAt);
  }
  if (Array.isArray(snapRes.peers)) dropHandoffsOfRemovedPeers(snapRes.peers);

  const hasLocalEntry = Boolean(
    (localCoreId && machinesMap[localCoreId]) || Object.values(machinesMap).some((m) => m && m.machine == null)
  );
  if (hasLocalEntry) _syncedMachines.add("local");
  for (const alias of coveredRemoteAliases) _syncedMachines.add(alias);

  if (
    syncedLocal ||
    localOverrides ||
    localFleet ||
    Object.keys(remoteMachineSettings).length > 0 ||
    Object.keys(remoteMachineEffective).length > 0
  ) {
    mergeSyncedSettingsIntoShared(
      syncedLocal,
      remoteMachineSettings,
      remoteMachineEffective,
      localOverrides,
      localFleet,
      Object.keys(remoteV2Peers).length > 0 ? remoteV2Peers : null
    );
  }
  if (hasLocalEntry) reconcileSentUnknown(null);
  // Peer entries in this composite can be cached, even when the peer is offline.
}

function isNewerCleanup(next: any, held: any): boolean {
  if (!next || typeof next !== "object") return false;
  return !(Number(held?.lastRun?.finishedAt) > (Number(next.lastRun?.finishedAt) || 0));
}

/** Counts the changes of handoffs that events and replies bring. */
let _handoffClock = 0;
const _handoffChangedAt = new Map<string, number>();

/** An older hub reads the handoffs of a peer once, and does not learn how they end. */
function hubFollowsPeerHandoffs(): boolean {
  return Boolean(_daemonClient?.capabilities.includes("peer-handoffs"));
}

const isRunningHandoff = (tr: HandoffTransferView): boolean =>
  !["completed", "failed", "cancelled"].includes(tr.status);

/**
 * Applies the open handoffs that `owner`'s daemon runs. With `complete`, one that is missing has ended;
 * a snapshot leaves an empty list out. A change after `readAt`, when the list was requested, stays.
 */
function applyListedHandoffs(
  owner: string | null,
  listed: unknown,
  complete: boolean,
  readAt: number = _handoffClock
): void {
  const incoming = new Map<string, HandoffTransferView>();
  for (const tr of Array.isArray(listed) ? listed : []) if (tr?.id) incoming.set(tr.id, tr);
  const held = rawDomainState().activeHandoffs || {};
  const next: Record<string, HandoffTransferView> = {};
  const ended: HandoffTransferView[] = [];
  for (const [id, tr] of Object.entries(held)) {
    const changedSince = (_handoffChangedAt.get(id) ?? 0) > readAt;
    if ((tr.owner ?? null) !== owner || changedSince || !complete || incoming.has(id)) next[id] = tr;
    else if (isRunningHandoff(tr)) ended.push(tr);
  }
  for (const [id, tr] of incoming) {
    const prev = held[id];
    if ((_handoffChangedAt.get(id) ?? 0) > readAt || (prev && prev.updatedAtMs > tr.updatedAtMs)) continue;
    next[id] = { ...tr, owner };
    if (prev && isRunningHandoff(prev) && tr.status === "failed") ended.push(tr);
  }
  if (Object.keys(held).length === 0 && incoming.size === 0) return;
  mutateState((d) => {
    d.activeHandoffs = next;
  });
  // The app that started a handoff tells how it ended.
  if (owner !== null) return;
  for (const tr of ended) {
    if (tr.status === "failed") notifyHandoffEnd(tr);
    else noticeMissedHandoffEnd(tr.id).catch(() => {});
  }
}

/** The list does not tell whether a handoff that is missing was completed or cancelled. */
async function noticeMissedHandoffEnd(id: string): Promise<void> {
  const res = (await sendDaemonRpc((c) => c.handoffStatus(id))) as { transfer?: HandoffTransferView } | null;
  if (res?.transfer?.id) applyHandoffUpdatedEvent(res.transfer);
}

function dropHandoffsOfRemovedPeers(peers: any[]): void {
  const names = new Set(peers.map((p) => p?.name));
  const held = rawDomainState().activeHandoffs || {};
  const kept = Object.entries(held).filter(([, tr]) => tr.owner == null || names.has(tr.owner));
  if (kept.length === Object.keys(held).length) return;
  mutateState((d) => {
    d.activeHandoffs = Object.fromEntries(kept);
  });
}

/** The hub does not relay a peer's cleanup results, and an older one not its handoffs: its copy can be old. */
async function readUnrelayedPeerState(client: KeepClient, machine: string): Promise<void> {
  const readAt = _handoffClock;
  const res = (await client.getSnapshot({ machine })) as Record<string, any> | null;
  const snapshot = res?.snapshot;
  if (client !== _daemonClient || !snapshot) return;
  mutateState((d) => {
    const mk = normalizeMachineKey(machine);
    const held = d.cleanupByMachine?.[mk];
    if (isNewerCleanup(snapshot.cleanup, held)) {
      d.cleanupByMachine = { ...d.cleanupByMachine, [mk]: { ...held, ...snapshot.cleanup } };
    }
  });
  applyListedHandoffs(machine, snapshot.active_handoffs, true, readAt);
}

function readUnrelayedPeerStates(client: KeepClient, peers: unknown): void {
  for (const peer of Array.isArray(peers) ? peers : []) {
    if (peer?.name && peer.state === "connected") readUnrelayedPeerState(client, peer.name).catch(() => {});
  }
}

/**
 * Applies the hub's copy of a peer. It has every event that the hub sent, but replies and state reads
 * that came straight from the peer can be ahead of it.
 */
function applyHubPeerSnapshot(coreId: string, mSnap: Record<string, any>): void {
  const mAlias: string = mSnap.machine;
  const history = snapshotHistory(mSnap);
  const knownHistory = _settingsHistoryByMachine.get(mAlias);
  const lastSeq = _lastSeqByCore.get(coreId);
  // An older hub does not name the history: a lower head can then also be a store that started over.
  if (history !== undefined && history === knownHistory && lastSeq != null && mSnap.head_seq < lastSeq) return;
  let snapshot = mSnap;
  if (mSnap.head_seq === lastSeq && (history === undefined || history === knownHistory)) {
    // Creating and deleting have a seq, so a session that is not held here was deleted by a reply.
    const held = rawDomainState().sessions;
    const deleted = Object.keys(mSnap.sessions).filter((id) => !held[remoteScopedTabKey(mAlias, id)]);
    if (deleted.length > 0) {
      const sessions = { ...mSnap.sessions };
      for (const id of deleted) delete sessions[id];
      snapshot = { ...mSnap, sessions, deleted_tabs: [...(mSnap.deleted_tabs || []), ...deleted] };
    }
  }
  // Nothing awaits this answer: the copy can predate a mutation whose reply was lost.
  applySingleMachineSnapshot(coreId, snapshot, new Set());
}

function applySingleMachineSnapshot(
  coreId: string,
  mSnap: Record<string, any> | null | undefined,
  awaiting?: ReadonlySet<string>,
  /** Set when the machine itself answered: `_handoffClock` at the request. */
  ownerReadAt?: number
): void {
  if (!mSnap || typeof mSnap !== "object") return;
  const localCoreId = _daemonClient?.statusInfo?.localCoreId || null;
  const isLocal = coreId === localCoreId || mSnap.machine == null;
  const mAlias: string | null = isLocal ? null : mSnap.machine || null;
  const history = snapshotHistory(mSnap);
  if (Number.isFinite(mSnap.head_seq)) _lastSeqByCore.set(coreId, mSnap.head_seq);
  _syncedMachines.add(isLocal ? "local" : mAlias || "local");

  const deletedProjectKeys = new Set<string>();
  for (const delK of Array.isArray(mSnap.deleted_projects) ? mSnap.deleted_projects : []) {
    const k = normalizeDeletedProjectKey(delK, mAlias);
    if (k) deletedProjectKeys.add(k);
  }

  const prevUnloadedMap = snapshotUnloadedMap(rawDomainState().sessions);
  // An answer for `awaiting` is not ordered with the views held, unless the peer's store started over.
  const knownHistory = _settingsHistoryByMachine.get(mAlias);
  const sameHistory = history === undefined || knownHistory === undefined || history === knownHistory;
  const heldSessions = awaiting && sameHistory ? { ...rawDomainState().sessions } : {};
  const updatedHostSessions: Record<string, SessionView> = {};
  mutateState((d) => {
    for (const [k, v] of Object.entries(d.projects)) {
      if ((v?.machine ?? null) === mAlias || deletedProjectKeys.has(k)) delete d.projects[k];
    }
    for (const [k, v] of Object.entries(d.gitCache)) {
      if ((v?.machine ?? null) === mAlias) delete d.gitCache[k];
    }
    for (const [k, v] of Object.entries(d.prCache)) {
      if ((v?.machine ?? null) === mAlias) delete d.prCache[k];
    }
    if (isLocal) {
      for (const k of Object.keys(d.sessions)) {
        if (!k.includes("/")) delete d.sessions[k];
      }
    } else if (mAlias) {
      for (const k of Object.keys(d.sessions)) {
        if (k.startsWith(`${mAlias}/`)) delete d.sessions[k];
      }
    }

    for (const pRec of Object.values((mSnap.projects || {}) as Record<string, any>)) {
      if (!pRec?.folder) continue;
      const pKey = projectStorageKey(mAlias, pRec.folder);
      d.projects[pKey] = { ...pRec, key: pKey, machine: mAlias };
    }
    const hostSessionKeys = new Set<string>();
    for (const [rawId, rawView] of Object.entries((mSnap.sessions || {}) as Record<string, any>)) {
      let norm = normalizeSessionView(rawView, isLocal, mAlias, rawId);
      if (!norm) continue;
      const held = heldSessions[norm.id];
      if (held && compareSessionViews(norm, held) < 0) norm = held;
      d.sessions[norm.id] = norm;
      updatedHostSessions[norm.id] = norm;
      hostSessionKeys.add(norm.id);
    }
    syncPendingDeletedTabsForHost(mAlias, mSnap.deleted_tabs, hostSessionKeys);
    for (const gRec of Object.values((mSnap.git_cache || {}) as Record<string, any>)) {
      if (!gRec?.cwd) continue;
      d.gitCache[locKey(mAlias, gRec.cwd)] = { ...gRec, machine: mAlias };
    }
    for (const prRec of Object.values((mSnap.pr_cache || {}) as Record<string, any>)) {
      if (!prRec?.root || !prRec?.branch) continue;
      d.prCache[prCacheKey(mAlias, prRec.root, prRec.branch)] = { ...prRec, machine: mAlias };
    }
    if (isLocal && Array.isArray(mSnap.machines)) d.machines = mSnap.machines;
    const mk = normalizeMachineKey(mAlias);
    if (isNewerCleanup(mSnap.cleanup, isLocal ? null : d.cleanupByMachine?.[mk])) {
      d.cleanupByMachine = {
        ...(d.cleanupByMachine || {}),
        [mk]: { ...(d.cleanupByMachine?.[mk] || {}), ...mSnap.cleanup },
      };
      if (isLocal) d.cleanup = { ...d.cleanup, ...mSnap.cleanup };
    }
  });
  retainFocusForUnloadedTransitions(prevUnloadedMap, updatedHostSessions);
  const complete = isLocal || ownerReadAt !== undefined || hubFollowsPeerHandoffs();
  applyListedHandoffs(mAlias, mSnap.active_handoffs, complete, ownerReadAt);

  if (mSnap.settings && !settingsPacketPredatesAck(mAlias, mSnap.head_seq, history)) {
    const snapFleet = isLocal
      ? mSnap.fleet_settings && typeof mSnap.fleet_settings === "object"
        ? mSnap.fleet_settings
        : {}
      : mSnap.fleet_settings;
    applySyncedMachineSettings(mAlias, mSnap.settings, mSnap.settings_overrides, snapFleet);
  }
  if (history !== undefined) _settingsHistoryByMachine.set(mAlias, history);
  reconcileSentUnknown(mAlias, undefined, awaiting);
}

function applyStatePatchEvent(ev: Record<string, any>): void {
  const data = ev?.data || {};
  const cid = ev?.core_id || data.core_id || null;
  const mAlias: string | null = data.machine ?? null;
  const isLocal = !mAlias;
  const kind = data.kind;
  const entityId = data.entity_id || "";
  const payload = data.payload;
  const seq = Number.isFinite(ev?.seq) ? ev.seq : data.seq;
  if (cid && Number.isFinite(seq)) {
    _lastSeqByCore.set(cid, seq);
  }
  _syncedMachines.add(mAlias || "local");

  if (kind === "update_settings") {
    if (payload && typeof payload === "object" && !settingsPacketPredatesAck(mAlias, seq)) {
      const { __settingsOverrides, __fleetSettings, ...cleanPayload } = payload;
      const patchHasFleet = Boolean(mAlias && __fleetSettings && typeof __fleetSettings === "object");
      applySyncedMachineSettings(
        mAlias,
        cleanPayload,
        __settingsOverrides,
        __fleetSettings,
        patchHasFleet ? true : null
      );
    }
    reconcileSentUnknown(mAlias, { kind: "meta", key: "" });
    return;
  }

  let normSession =
    kind === "upsert_session" && payload && typeof payload === "object"
      ? normalizeSessionView(payload, isLocal, mAlias, entityId)
      : null;
  const tabKey =
    kind === "upsert_session"
      ? normSession?.id || (mAlias ? remoteScopedTabKey(mAlias, entityId) : entityId)
      : kind === "remove_session"
        ? mAlias
          ? remoteScopedTabKey(mAlias, entityId)
          : entityId
        : null;
  const prevSession = tabKey ? rawDomainState().sessions?.[tabKey] || getState().sessions?.[tabKey] : null;
  if (normSession && isStaleSessionView(normSession.id, normSession, true)) normSession = null;

  if (kind === "upsert_git_cache" && payload?.cwd) {
    batchMutateCache({ gitUpdates: { [locKey(mAlias, payload.cwd)]: { ...payload, machine: mAlias } } });
  } else if (kind === "upsert_pr_cache" && payload?.root && payload?.branch) {
    batchMutateCache({
      prUpdates: { [prCacheKey(mAlias, payload.root, payload.branch)]: { ...payload, machine: mAlias } },
    });
  } else {
    mutateState((d) => {
      if (kind === "upsert_project" && payload?.folder) {
        const pKey = projectStorageKey(mAlias, payload.folder);
        d.projects[pKey] = { ...payload, key: pKey, machine: mAlias };
      } else if (kind === "remove_project") {
        const remKey = normalizeDeletedProjectKey(entityId, mAlias);
        delete d.projects[remKey];
        delete d.projects[entityId];
      } else if (kind === "upsert_session" && normSession && tabKey) {
        d.sessions[tabKey] = normSession;
        if (_pendingDeletedTabs.delete(tabKey)) publishPendingDeletedTabs();
      } else if (kind === "remove_session" && tabKey) {
        delete d.sessions[tabKey];
        _pendingDeletedTabs.add(tabKey);
        publishPendingDeletedTabs();
      }
    });
  }

  if (kind === "remove_session" && tabKey) {
    clearFocusRetain(tabKey);
  } else if (kind === "upsert_session" && normSession && tabKey) {
    const wasUnloaded = prevSession?.residency === "unloaded";
    const isUnloaded = normSession.residency === "unloaded";
    const curSpaces = typeof spaces === "function" ? spaces() : [];
    const curPanes = typeof panes === "function" ? panes() : [];
    const curTerms = typeof terminals === "function" ? terminals() : [];
    const curFocused = typeof focused === "function" ? focused() : null;
    if (!wasUnloaded && isUnloaded) {
      if (shouldRetainFocusForTransition(tabKey, curFocused, curSpaces, curPanes, curTerms)) {
        armFocusRetain(tabKey, "unload");
      }
    } else if (wasUnloaded && !isUnloaded) {
      if (shouldRetainFocusForTransition(tabKey, curFocused, curSpaces, curPanes, curTerms)) {
        armFocusRetain(tabKey, "resume");
      }
    }
  }

  if (kind === "remove_session" && tabKey && getUi().viewingSettledTab === tabKey) {
    mutateUi((u) => {
      if (u.viewingSettledTab === tabKey) u.viewingSettledTab = null;
    });
  }
  if (tabKey) reconcileSentUnknown(mAlias, { kind: "session", key: tabKey });
  else if (kind === "upsert_project" && payload?.folder) {
    reconcileSentUnknown(mAlias, { kind: "project", key: projectStorageKey(mAlias, payload.folder) });
  } else if (kind === "remove_project") {
    reconcileSentUnknown(mAlias, { kind: "project", key: normalizeDeletedProjectKey(entityId, mAlias) });
  }
}

/** Applies the events held back during a sync, in one state batch. False when one is missing. */
function applyBufferedSyncEvents(cx: KeepCx | Record<string, any> | null): boolean {
  const pendingEvents = _bufferedSyncEvents;
  _bufferedSyncEvents = [];
  _syncBuffering = false;
  let gapDetected = false;
  withStateBatch(() => {
    for (const ev of pendingEvents) {
      if (ev.event === "sync.reset_required") {
        gapDetected = true;
        break;
      }
      if (ev.event === "doc.synced") {
        markKeepDocWrite({ machine: ev.data?.machine ?? null, version: ev.data?.version ?? null });
        continue;
      }
      if (ev.event === "state.snapshot") {
        applySingleMachineSnapshot(ev.core_id, ev.data?.snapshot);
        continue;
      }
      if (ev.event === "cleanup.status" && ev.data?.cleanup) {
        mutateState((d) => {
          const evMachine = ev.data?.machine ?? ev.machine ?? null;
          const mk = normalizeMachineKey(evMachine);
          const nextClean = { ...(d.cleanupByMachine?.[mk] || {}), ...ev.data.cleanup };
          d.cleanupByMachine = { ...(d.cleanupByMachine || {}), [mk]: nextClean };
          if (!evMachine) d.cleanup = { ...(d.cleanup || {}), ...ev.data.cleanup };
        });
        continue;
      }
      if (ev.event === "machines.updated" && Array.isArray(ev.data?.machines)) {
        mutateState((d) => {
          d.machines = ev.data.machines;
        });
        continue;
      }
      if (ev.event === "handoff.updated" && ev.data?.transfer?.id) {
        applyHandoffUpdatedEvent(ev.data.transfer, resolveEventHost(ev).mAlias);
        continue;
      }
      if (ev.event !== "state.patch" && ev.event !== "session.upserted" && ev.event !== "session.removed") {
        continue;
      }
      if (
        ev.event === "session.removed" ||
        (ev.event === "session.upserted" &&
          (ev.data?.session?.residency === "unloaded" || ev.data?.session?.shelf === "settled")) ||
        (ev.event === "state.patch" &&
          (ev.data?.kind === "remove_session" ||
            (ev.data?.kind === "upsert_session" &&
              (ev.data?.payload?.residency === "unloaded" || ev.data?.payload?.shelf === "settled"))))
      ) {
        markKeepDocWrite({ machine: ev.data?.machine ?? null });
      }
      const cid = ev.core_id || ev.data?.core_id || null;
      const seq = Number.isFinite(ev.seq) ? ev.seq : ev.data?.seq;
      const prevSeq = cid ? _lastSeqByCore.get(cid) : undefined;
      if (prevSeq != null && Number.isFinite(seq)) {
        if (seq <= prevSeq) continue;
        if (seq > prevSeq + 1) {
          gapDetected = true;
          break;
        }
      }
      if (ev.event === "session.upserted") applySessionUpsertedEvent(ev);
      else if (ev.event === "session.removed") applySessionRemovedEvent(ev);
      else applyStatePatchEvent(ev);
    }
  }, cx);
  return !gapDetected;
}

/** Repeats a sync whose state read failed, a few times. After that, the next connection reads again. */
function scheduleSyncRetry(cx: KeepCx | Record<string, any> | null): void {
  const delay = SYNC_RETRY_DELAYS_MS[_syncRetries];
  if (delay === undefined) return;
  _syncRetries++;
  _cancelSyncRetry = scheduleSafeTimer(delay, () => {
    _cancelSyncRetry = null;
    syncSnapshotFromDaemon(cx).catch(() => {});
  });
}

async function syncSnapshotFromDaemon(
  cx: KeepCx | Record<string, any> | null = null,
  { forceFull = false }: { forceFull?: boolean } = {}
): Promise<void> {
  if (!_daemonClient || !_daemonClient.isConnected()) return;
  if (_daemonSnapshotPromise) return _daemonSnapshotPromise;
  _cancelSyncRetry?.();
  _cancelSyncRetry = null;
  _daemonSnapshotPromise = (async () => {
    let incomplete = false;
    if (_stateBatchDepth > 0 || _stateBatchDraft !== null || _stateBatchCommitPending) {
      _stateBatchDepth = 0;
      _stateBatchDraft = null;
      _stateBatchDirty = false;
      _stateBatchCommitPending = false;
      _lastSeqByCore.clear();
      forceFull = true;
    }
    _syncBuffering = true;
    _bufferedSyncEvents = [];
    try {
      // A local snapshot requested after these ACKs reads the local store as it is now, so it
      // supersedes the local ACK even from a restored or replaced core. Peer parts of a resync may
      // come from the hub's cache (reset_required can be plain event overflow), so peer ACKs
      // stay until that peer disconnects.
      const acksBeforeSync = new Map(_settingsAckSeqByMachine);
      const localCid = _daemonClient.statusInfo?.localCoreId || null;
      const lastSeq = localCid ? _lastSeqByCore.get(localCid) : undefined;
      let didDeltaLocal = false;

      if (
        !forceFull &&
        localCid &&
        localCid === _lastSyncedLocalCoreId &&
        Number.isFinite(lastSeq) &&
        (lastSeq ?? 0) > 0
      ) {
        try {
          const deltaRes = (await _daemonClient.syncSince(null, lastSeq)) as Record<string, any> | null;
          if (deltaRes?.mode === "delta" && Array.isArray(deltaRes.events)) {
            const evCid = deltaRes.core_id || localCid;
            withStateBatch(() => {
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
              if (deltaRes.sessions && typeof deltaRes.sessions === "object") {
                mutateState((d) => {
                  const nextLocal: Record<string, SessionView> = {};
                  for (const [k, v] of Object.entries(d.sessions || {})) {
                    if (k.includes("/")) nextLocal[k] = v;
                  }
                  for (const [rawId, rawView] of Object.entries(deltaRes.sessions as Record<string, any>)) {
                    const norm = normalizeSessionView(rawView, true, null, rawId);
                    if (norm) nextLocal[norm.id] = norm;
                  }
                  d.sessions = nextLocal;
                });
              }
              if (Array.isArray(deltaRes.machines)) {
                mutateState((d) => {
                  d.machines = deltaRes.machines;
                });
              }
            }, cx);
            _syncedMachines.add("local");
            didDeltaLocal = true;
          } else if (deltaRes?.mode === "snapshot" && deltaRes.snapshot) {
            releaseSettingsAcks(acksBeforeSync, null);
            applySingleMachineSnapshot(deltaRes.core_id || localCid, deltaRes.snapshot);
            _syncedMachines.add("local");
            didDeltaLocal = true;
          }
        } catch {}
      }

      if (didDeltaLocal) {
        // The delta covers this machine only. The hub has the last state of every peer, also of one that
        // came back, or left, while this client was away.
        const client = _daemonClient;
        const readAt = _handoffClock;
        const hub = (await client.getSnapshot(null).catch(() => null)) as Record<string, any> | null;
        if (hub?.machines) {
          withStateBatch(() => {
            for (const [cid, ms] of Object.entries(hub.machines as Record<string, any>)) {
              // The delta has no handoffs.
              if (cid === localCid) applyListedHandoffs(null, ms?.active_handoffs, true, readAt);
              else if (ms?.machine && ms.sessions) applyHubPeerSnapshot(cid, ms);
            }
          }, cx);
          readUnrelayedPeerStates(client, hub.peers);
        } else incomplete = true;
        refreshDaemonPeers().catch(() => {});
      } else {
        const readAt = _handoffClock;
        const snapRes = (await _daemonClient.getSnapshot(null)) as Record<string, any> | null;
        releaseSettingsAcks(acksBeforeSync, null);
        applyServerFullSnapshot(snapRes, readAt);
        _syncedMachines.add("local");
        if (!hubFollowsPeerHandoffs()) readUnrelayedPeerStates(_daemonClient, snapRes?.peers);
      }

      if (!applyBufferedSyncEvents(cx) && _daemonClient?.isConnected()) {
        // One more read closes the gap. Events are held back again, since they can be newer than its answer.
        _syncBuffering = true;
        const resyncAt = _handoffClock;
        const resyncSnap = (await _daemonClient.getSnapshot(null).catch(() => null)) as Record<string, any> | null;
        if (resyncSnap) applyServerFullSnapshot(resyncSnap, resyncAt);
        else incomplete = true;
        if (!applyBufferedSyncEvents(cx)) _pendingForceFullResync = true;
      }

      flushDaemonRpcOutbox(cx).catch(() => {});
      flushDaemonRpcActions(cx).catch(() => {});
      syncToastTimer(cx);
      sweepUiFlightHints();
      syncHostChrome();
      warmConnectedPeerHomes(cx);
      cx?.notify?.();
    } catch {
      incomplete = true;
    } finally {
      const rerunFull = _pendingForceFullResync;
      _pendingForceFullResync = false;
      _syncBuffering = false;
      _bufferedSyncEvents = [];
      _daemonSnapshotPromise = null;
      if (!incomplete) _syncRetries = 0;
      if (_daemonSyncOwner && _daemonClient?.isConnected()) {
        if (rerunFull) syncSnapshotFromDaemon(cx, { forceFull: true }).catch(() => {});
        else if (incomplete) scheduleSyncRetry(cx);
      }
    }
  })();
  return _daemonSnapshotPromise;
}

export function markTabSeen(tabId: string | null | undefined, seenTurn = 0): void {
  if (!tabId || (typeof checking === "function" && checking())) return;
  const st = getState();
  const view = lookupSessionView(st.sessions, tabId);
  const nextSeen = Math.max(Number(seenTurn) || 0, view?.lastTurn || 0);
  const hasFailedChild = (view?.children?.failed || 0) > 0;
  if (!hasFailedChild && !view?.unread && (view?.seenTurn || 0) >= nextSeen) return;
  const metaKey = view?.id || tabId;
  const m = getTabMachine(metaKey);
  enqueueDaemonMutation({
    method: "session.mark_seen",
    params: {
      ...toRpcTargetParams(resolveDaemonTarget(m)),
      tab_id: wireTabIdForMachine(metaKey, m),
      seen_turn: nextSeen,
    },
    threadKey: metaKey,
    patch: { unread: false, seenTurn: nextSeen },
    dedupeKey: `mark_seen:${metaKey}`,
  });
}

const IN_FRONT_REPORT_MS = 15 * 60_000;
/** The last report of each thread to the connected daemon, by tab id. */
const _inFrontReports = new Map<string, { terminals: string; at: number }>();

/**
 * Tells the daemon that the user has this thread in front, so that a shell in use does not settle as inactive. Reports
 * at once, when a terminal is added, and then every 15 minutes. Returns when the next report is due.
 */
export function reportTabInFront(tabId: string): number {
  // An older daemon does not know the request.
  if (!_daemonClient?.isConnected() || !_daemonClient.capabilities.includes("session-in-front")) return Infinity;
  const now = Date.now();
  const terminals = panes()
    .filter((p) => p.tab === tabId && p.terminal)
    .map((p) => p.terminal)
    .join();
  const last = _inFrontReports.get(tabId);
  if (last && last.terminals === terminals && now - last.at < IN_FRONT_REPORT_MS) return last.at + IN_FRONT_REPORT_MS;
  for (const [id, report] of _inFrontReports) if (now - report.at >= IN_FRONT_REPORT_MS) _inFrontReports.delete(id);
  _inFrontReports.set(tabId, { terminals, at: now });
  const m = getTabMachine(tabId);
  _daemonClient.sessionInFront(wireTabIdForMachine(tabId, m), resolveDaemonTarget(m)).catch(() => {});
  return now + IN_FRONT_REPORT_MS;
}

export function checkPendingDaemonReconnect(): void {
  if (!_daemonSyncOwner || !_daemonClient) return;
  const req = shared("keep.daemonReconnectReq") as { ts?: number } | null | undefined;
  const reqTs = Number(req?.ts) || 0;
  if (reqTs > _lastHandledReconnectTs) {
    _lastHandledReconnectTs = reqTs;
    _daemonClient.reconnect().catch(() => {});
  }
}

let _localStartPromise: Promise<boolean> | null = null;

export function localDaemonExeCandidates(): string[] {
  const h = typeof home === "function" ? String(home() || "").replace(/[\\/]+$/, "") : "";
  const appDir = typeof appHome === "function" ? String(appHome() || "").replace(/[\\/]+$/, "") : "";
  const plat = hostWindow()?.platform || "macos";
  const raw: string[] = [];
  if (plat === "windows") {
    if (appDir) raw.push(`${appDir}\\bin\\herdr-keepd.exe`, `${appDir}/bin/herdr-keepd.exe`);
    if (h) raw.push(`${h}\\.local\\bin\\herdr-keepd.exe`);
    raw.push("herdr-keepd.exe", "herdr-keepd");
  } else if (plat === "macos") {
    if (h) raw.push(`${h}/.local/libexec/herdr-keepd/herdr-keepd`);
    if (appDir) raw.push(`${appDir}/bin/herdr-keepd`);
    if (h) {
      raw.push(`${h}/.nix-profile/bin/herdr-keepd`);
      const m = h.match(/^\/Users\/([^/]+)$/);
      if (m?.[1]) raw.push(`/etc/profiles/per-user/${m[1]}/bin/herdr-keepd`);
      raw.push(`${h}/.local/bin/herdr-keepd`);
    }
    raw.push("/opt/homebrew/bin/herdr-keepd", "/usr/local/bin/herdr-keepd", "herdr-keepd");
  } else {
    if (appDir) raw.push(`${appDir}/bin/herdr-keepd`);
    if (h) {
      raw.push(`${h}/.nix-profile/bin/herdr-keepd`);
      const m = h.match(/^\/home\/([^/]+)$/);
      if (m?.[1]) raw.push(`/etc/profiles/per-user/${m[1]}/bin/herdr-keepd`);
      raw.push(`${h}/.local/bin/herdr-keepd`);
    }
    raw.push("/run/current-system/sw/bin/herdr-keepd", "/usr/local/bin/herdr-keepd", "herdr-keepd");
  }
  return [...new Set(raw.filter(Boolean))];
}

export async function maybeAutoStartLocalDaemon({
  force = false,
  session = null,
}: {
  force?: boolean;
  session?: string | null;
} = {}): Promise<boolean> {
  if (typeof checking === "function" && checking()) return false;
  if (_localStartPromise) return await _localStartPromise;
  const now = Date.now();
  if (!force && now - _localStartAttemptedAt < LOCAL_DAEMON_START_COOLDOWN_MS) return false;
  _localStartAttemptedAt = now;
  _localStartInFlight = true;
  _localStartPromise = (async () => {
    try {
      const sess = String(session || _daemonClient?.session || "default").trim() || "default";
      const args = ["serve", "--daemon", "--managed-by-app", "--session", sess];
      let started = false;
      for (const exe of localDaemonExeCandidates()) {
        const res = await exec(exe, args, { timeout: 10000 } as any).catch(() => ({ code: -1 }));
        if (res?.code === 0) {
          started = true;
          break;
        }
      }
      if (started && _daemonSyncOwner && _daemonClient && !_daemonClient.isConnected()) {
        _daemonClient.reconnect().catch(() => {});
      }
      return started;
    } finally {
      _localStartInFlight = false;
      _localStartPromise = null;
    }
  })();
  return await _localStartPromise;
}

function checkLiveSeqGap(ev: Record<string, any>): "apply" | "skip" | "gap" {
  const cid = ev?.core_id || ev?.data?.core_id || null;
  const rawSeq = ev?.seq ?? ev?.data?.seq;
  const seq = typeof rawSeq === "number" && Number.isFinite(rawSeq) ? rawSeq : null;
  if (!cid || seq == null) return "apply";
  const prevSeq = _lastSeqByCore.get(cid);
  if (prevSeq == null || !Number.isFinite(prevSeq)) return "apply";
  if (seq <= prevSeq) return "skip";
  if (seq > prevSeq + 1) return "gap";
  return "apply";
}

function triggerLiveGapResync(cx: KeepCx | Record<string, any> | null): void {
  if (_liveCoalesceCancel) {
    _liveCoalesceCancel();
    _liveCoalesceCancel = null;
  }
  _livePendingEvents = [];
  _livePendingCx = null;
  if (_daemonSnapshotPromise) {
    _pendingForceFullResync = true;
    return;
  }
  syncSnapshotFromDaemon(cx, { forceFull: true }).catch(() => {});
}

function applySingleLiveBurstEvent(ev: KeepRpcEvent, cx: KeepCx | Record<string, any> | null): void {
  if (ev.event === "session.upserted") {
    applySessionUpsertedEvent(ev);
  } else if (ev.event === "session.removed") {
    applySessionRemovedEvent(ev);
  } else if (ev.event === "state.patch") {
    applyStatePatchEvent(ev);
  }
  void cx;
}

function recoverInterruptedStateBatch(cx: KeepCx | Record<string, any> | null = null): boolean {
  if (_stateBatchDepth === 0 && _stateBatchDraft === null && !_stateBatchCommitPending) {
    return false;
  }
  _stateBatchDepth = 0;
  _stateBatchDraft = null;
  _stateBatchDirty = false;
  _stateBatchCommitPending = false;
  _lastSeqByCore.clear();
  triggerLiveGapResync(cx);
  return true;
}

function flushLiveCoalesceQueue(): void {
  _liveCoalesceCancel = null;
  if (_livePendingEvents.length === 0) return;
  const queued = _livePendingEvents;
  const cx = _livePendingCx;
  _livePendingEvents = [];
  _livePendingCx = null;
  if (recoverInterruptedStateBatch(cx)) return;
  // Keep only the latest unsequenced `session.upserted` per (core_id, machine, tab_id),
  // stopping if `session.removed` or a sequenced mutation intervenes.
  const compacted: KeepRpcEvent[] = [];
  for (const ev of queued) {
    let dropEv = false;
    if (ev.event === "session.upserted" && ev.seq == null) {
      const kCore = ev.core_id || "";
      const kMach = ev.data?.machine ?? "";
      const kTab = ev.data?.session?.id || "";
      if (kTab) {
        for (let i = compacted.length - 1; i >= 0; i--) {
          const prev = compacted[i];
          if (
            prev.event === "session.removed" &&
            (prev.core_id || "") === kCore &&
            (prev.data?.machine ?? "") === kMach &&
            (prev.data?.tab_id || prev.data?.tabId || "") === kTab
          ) {
            break;
          }
          if (
            prev.event === "session.upserted" &&
            prev.seq == null &&
            (prev.core_id || "") === kCore &&
            (prev.data?.machine ?? "") === kMach &&
            (prev.data?.session?.id || "") === kTab
          ) {
            if (compareSessionViews(ev.data.session, prev.data.session) < 0) {
              dropEv = true;
            } else {
              compacted.splice(i, 1);
            }
            break;
          }
        }
      }
    }
    if (!dropEv) compacted.push(ev);
  }
  let gapDetected = false;
  let commitErrored = false;
  try {
    withStateBatch(() => {
      for (const ev of compacted) {
        const seqStatus = checkLiveSeqGap(ev);
        if (seqStatus === "skip") continue;
        if (seqStatus === "gap") {
          gapDetected = true;
          break;
        }
        applySingleLiveBurstEvent(ev, cx);
      }
    }, cx);
  } catch {
    commitErrored = true;
  }
  if (gapDetected || commitErrored) {
    if (gapDetected) triggerLiveGapResync(cx);
    return;
  }
  _liveCoalesceWindowUntil = Date.now() + LIVE_COALESCE_WINDOW_MS;
  sweepUiFlightHints();
  syncHostChrome();
  cx?.notify?.();
}

export function startDaemonSync(cx: KeepCx | Record<string, any> | null = null): void {
  if (typeof checking === "function" && checking()) return;
  stopDaemonSync({ disconnect: true });
  _daemonSyncOwner = true;
  _lastHandledReconnectTs = Number((shared("keep.daemonReconnectReq") as { ts?: number } | null)?.ts) || 0;
  setShared(HEADER_OWNER_SHARED_KEY, { at: Date.now() });
  for (const legacyKey of [
    "keep.gitCache",
    "keep.gitCacheRev",
    "keep.prCache",
    "keep.prCacheRev",
    "keep.previews",
    "keep.previewsRev",
  ]) {
    if (shared(legacyKey) != null) setShared(legacyKey, null);
  }
  _syncedMachines.clear();
  _localStartAttemptedAt = 0;
  _localStartInFlight = false;
  _outboxFlushRunning = false;
  _outboxFlushToken++;
  _syncBuffering = false;
  _bufferedSyncEvents = [];
  _pendingForceFullResync = false;
  clearOutboxReconcile();
  setSyncTimerProviderFromCx(cx);
  scheduleSettingsExpiry();
  if (!_headerSlotId) {
    _headerSlotId = `herdr-keep-header-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
  const slotId = _headerSlotId;
  _daemonClient = new KeepClient({
    clientKind: "herdr-app",
    clientName: "herdr-keep",
    subscribeEvents: true,
    replaceSlot: true,
    slotId,
    autoReconnect: true,
  });

  _syncUnsubStatus = _daemonClient.onStatus((st) => {
    setShared("keep.daemonStatus", st);
    const uiBridgeEnabled =
      st.status === "connected" && Array.isArray(st.capabilities) && st.capabilities.includes("ui-bridge");
    setShared("keep.ui_bridge.enabled", uiBridgeEnabled);
    if (st.status === "connected") {
      setShared(HEADER_OWNER_SHARED_KEY, { at: Date.now() });
      _syncRetries = 0;
      _inFrontReports.clear();
      syncSnapshotFromDaemon(cx);
      scheduleOutboxReconcile();
    } else {
      syncHostChrome();
      if (
        st.status === "disconnected" &&
        (st.errorCode === "daemon_offline" || st.errorCode === "connect_failed") &&
        st.lastFailure?.errorCode !== "unauthorized"
      ) {
        maybeAutoStartLocalDaemon();
      }
    }
    cx?.notify?.();
  });

  _syncUnsubEvent = _daemonClient.onEvent((ev) => {
    if (!ev || ev.type !== "event") return;
    if (ev.event === "doc.synced") {
      markKeepDocWrite({ machine: ev.data?.machine ?? null, version: ev.data?.version ?? null });
      return;
    }
    if (ev.event === "sync.reset_required") {
      if (_liveCoalesceCancel) {
        _liveCoalesceCancel();
        _liveCoalesceCancel = null;
      }
      _livePendingEvents = [];
      _livePendingCx = null;
      if (_daemonSnapshotPromise) {
        _pendingForceFullResync = true;
        return;
      }
      syncSnapshotFromDaemon(cx, { forceFull: true });
      return;
    }
    if (_syncBuffering) {
      if (
        ev.event === "state.snapshot" ||
        ev.event === "state.patch" ||
        ev.event === "session.upserted" ||
        ev.event === "session.removed" ||
        (ev.event === "handoff.updated" && Boolean(ev.data?.transfer?.id)) ||
        (ev.event === "machines.updated" && Array.isArray(ev.data?.machines)) ||
        (ev.event === "cleanup.status" && ev.data?.cleanup)
      ) {
        if (
          ev.event === "session.removed" ||
          (ev.event === "session.upserted" &&
            (ev.data?.session?.residency === "unloaded" || ev.data?.session?.shelf === "settled")) ||
          (ev.event === "state.patch" &&
            (ev.data?.kind === "remove_session" ||
              (ev.data?.kind === "upsert_session" &&
                (ev.data?.payload?.residency === "unloaded" || ev.data?.payload?.shelf === "settled"))))
        ) {
          markKeepDocWrite({ machine: ev.data?.machine ?? null });
        }
        _bufferedSyncEvents.push(ev);
        return;
      }
    }
    if (ev.event === "state.snapshot") {
      if (_liveCoalesceCancel) {
        _liveCoalesceCancel();
        _liveCoalesceCancel = null;
      }
      _livePendingEvents = _livePendingEvents.filter((item) => item.core_id !== ev.core_id);
      if (_livePendingEvents.length > 0) {
        flushLiveCoalesceQueue();
      } else {
        _livePendingCx = null;
      }
      applySingleMachineSnapshot(ev.core_id, ev.data?.snapshot);
      warmConnectedPeerHomes(cx);
      flushDaemonRpcOutbox(cx).catch(() => {});
    } else if (ev.event === "state.patch" || ev.event === "session.upserted" || ev.event === "session.removed") {
      if (
        ev.event === "session.removed" ||
        (ev.event === "session.upserted" &&
          (ev.data?.session?.residency === "unloaded" || ev.data?.session?.shelf === "settled")) ||
        (ev.event === "state.patch" &&
          (ev.data?.kind === "remove_session" ||
            (ev.data?.kind === "upsert_session" &&
              (ev.data?.payload?.residency === "unloaded" || ev.data?.payload?.shelf === "settled"))))
      ) {
        markKeepDocWrite({ machine: ev.data?.machine ?? null });
      }
      // Every event waits for a timer: applying one commits the whole state, and a burst applied in
      // the socket's own turn can exceed the host's 500 ms limit.
      _livePendingEvents.push(ev);
      _livePendingCx = cx;
      if (!hasLiveTimerProvider()) {
        _liveCoalesceCancel?.();
        flushLiveCoalesceQueue();
      } else if (!_liveCoalesceCancel) {
        const delayMs = Math.max(1, _liveCoalesceWindowUntil - Date.now());
        _liveCoalesceCancel = scheduleSafeTimer(delayMs, flushLiveCoalesceQueue);
      }
      return;
    } else if (ev.event === "peer.status" && ev.data) {
      const peers = [...getDaemonPeers()];
      const idx = peers.findIndex((p) => p.core_id === ev.data.core_id || p.name === ev.data.name);
      if (idx >= 0) peers[idx] = ev.data;
      else peers.push(ev.data);
      publishDaemonPeers(peers);
      syncRemoteV2PeersFromList(peers);
      if (ev.data.state !== "connected") _settingsAckSeqByMachine.delete(ev.data.name);
      if (ev.data.state === "connected") {
        warmConnectedPeerHomes(cx);
        scheduleOutboxReconcile();
        flushDaemonRpcOutbox(cx).catch(() => {});
      }
    } else if (ev.event === "machines.updated" && Array.isArray(ev.data?.machines)) {
      mutateState((d) => {
        d.machines = ev.data.machines;
      });
    } else if (ev.event === "handoff.updated" && ev.data?.transfer?.id) {
      applyHandoffUpdatedEvent(ev.data.transfer, resolveEventHost(ev).mAlias);
    } else if (ev.event === "cleanup.status" && ev.data?.cleanup) {
      mutateState((d) => {
        const evMachine = ev.data?.machine ?? ev.machine ?? null;
        const mk = normalizeMachineKey(evMachine);
        const nextClean = { ...(d.cleanupByMachine?.[mk] || {}), ...ev.data.cleanup };
        d.cleanupByMachine = { ...(d.cleanupByMachine || {}), [mk]: nextClean };
        if (!evMachine) d.cleanup = { ...(d.cleanup || {}), ...ev.data.cleanup };
      });
    }
    sweepUiFlightHints();
    syncHostChrome();
    cx?.notify?.();
  });

  _daemonClient.connect().catch(() => {});
}

export function markKeepHeaderMounted(): void {
  if (typeof checking === "function" && checking()) return;
  _headerMountedLocal = true;
  setShared(HEADER_OWNER_SHARED_KEY, { at: Date.now() });
  setShared(OPEN_DIALOGS_KEY, {});
  setShared(FOCUSED_FIELD_KEY, null);
}

export function stopDaemonSync({ disconnect = true }: { disconnect?: boolean } = {}): void {
  const ownerClosing = disconnect && (_daemonSyncOwner || _headerMountedLocal);
  _daemonSyncOwner = false;
  _headerMountedLocal = false;
  if (_liveCoalesceCancel) {
    _liveCoalesceCancel();
    _liveCoalesceCancel = null;
  }
  _livePendingEvents = [];
  _livePendingCx = null;
  _liveCoalesceWindowUntil = 0;
  _pendingForceFullResync = false;
  _cancelSyncRetry?.();
  _cancelSyncRetry = null;
  _stateBatchDepth = 0;
  _stateBatchDraft = null;
  _stateBatchDirty = false;
  _stateBatchCommitPending = false;
  _cachedStateRev = 0;
  _cachedDomainState = null;
  _lastWrittenStateJson = null;
  _lastWrittenStateRev = 0;
  _settingsAckSeqByMachine.clear();
  _settingsHistoryByMachine.clear();
  setShared(HEADER_OWNER_SHARED_KEY, null);
  const flight = readActionFlight();
  const unsent = [...readRpcActions(), ...flight.filter((entry) => !entry.phase)];
  setShared(ACTION_QUEUE_SHARED_KEY, []);
  const losingReply = (phase: OutboxEntry["phase"], owner?: string | null): boolean =>
    phase === "handed-off" && owner === _headerSlotId;
  writeActionFlight(
    flight
      .filter((entry) => entry.phase)
      .map((entry) =>
        ownerClosing && losingReply(entry.phase, entry.owner) ? { ...entry, phase: "sent-unknown" } : entry
      )
  );
  if (ownerClosing) {
    // The next owner must be able to reconcile even if this isolate never receives the disconnect.
    const queue = readRpcOutbox();
    if (queue.some((entry) => losingReply(entry.phase, entry.owner))) {
      setShared(
        OUTBOX_SHARED_KEY,
        queue.map((entry) => (losingReply(entry.phase, entry.owner) ? outboxWithUnknownResult(entry) : entry))
      );
    }
  }
  if (unsent.length) toastNotSent(unsent);
  clearOutboxReconcile();
  clearSettingsExpiry();
  _cancelToastTimer?.();
  _cancelToastTimer = null;
  _toastScheduledId = null;
  clearTransientIdleTimer();
  _cancelSideAnimTimer?.();
  _cancelSideAnimTimer = null;
  _cancelPanelAnimTimer?.();
  _cancelPanelAnimTimer = null;
  clearSyncTimerProvider();
  try {
    _syncUnsubStatus?.();
  } catch {}
  try {
    _syncUnsubEvent?.();
  } catch {}
  _syncUnsubStatus = null;
  _syncUnsubEvent = null;
  _syncBuffering = false;
  _bufferedSyncEvents = [];
  _pendingDeletedTabs.clear();
  publishPendingDeletedTabs();
  _syncedMachines.clear();
  _daemonHomePending.clear();
  if (disconnect) {
    _lastSeqByCore.clear();
    _lastSyncedLocalCoreId = null;
    _daemonHomeCache.clear();
  }
  _localStartAttemptedAt = 0;
  _localStartInFlight = false;
  _outboxFlushRunning = false;
  _outboxFlushToken++;
  pokeOutboxFlush();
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

export async function reconnectDaemon(): Promise<KeepClientStatusInfo | null> {
  if (typeof checking === "function" && checking()) return null;
  const reqTs = Date.now();
  setShared("keep.daemonReconnectReq", { ts: reqTs });
  if (_daemonSyncOwner && _daemonClient) {
    _lastHandledReconnectTs = reqTs;
    await _daemonClient.reconnect().catch(() => null);
    return getDaemonStatus();
  }
  recheckTransientResults();
  try {
    run("keep-header.reconnect_daemon");
  } catch {}
  return getDaemonStatus();
}

export async function refreshDaemonPeers(): Promise<DaemonPeer[]> {
  if (typeof checking === "function" && checking()) return [];
  const res = (await sendDaemonRpc((c) => c.refreshPeers()).catch(() => null)) as Record<string, any> | null;
  if (Array.isArray(res?.peers)) {
    publishDaemonPeers(res.peers);
    syncRemoteV2PeersFromList(res.peers);
    return res.peers;
  }
  return getDaemonPeers();
}

const DEFAULT_UI_STATE: KeepUiState = {
  searchQuery: "",
  projectFilter: null,
  settledVisibleCount: 10,
  expandedOlderSettled: false,
  collapsedSections: {},
  viewingSettledTab: null,
  projectHomeKey: null,
  projectHomeBindingKey: null,
  projectHomePrevTabId: null,
  rightPanelTab: "diff",
  toast: null,
  undoStack: [],
  lastAgent: null,
  dismissedPeerAlerts: [],
};

// =========================================================================
// Local-Only Remembered UX Preferences (`keep-local-prefs.json`)
// =========================================================================

export function bindingPrefKey(machine: string | null | undefined, folder: string | null | undefined): string {
  const mPrefix =
    machine && String(machine).trim() && String(machine).trim() !== "local" ? String(machine).trim() : "local";
  const normFolder = normalizeFolderPath(folder) || "";
  return `${mPrefix}::${normFolder}`;
}

export type MachineHealthState =
  | "connected"
  | "connecting"
  | "reconnecting"
  | "unreachable"
  | "needs_login"
  | "not_installed"
  | "mismatch"
  | "offline";

export function getMachineHealth(machine: string | null | undefined): {
  online: boolean;
  known: boolean;
  state: MachineHealthState;
  peer: DaemonPeer | null;
  errorCode: string | null;
} {
  const m = machine && String(machine).trim() && String(machine).trim() !== "local" ? String(machine).trim() : null;
  if (!m) {
    return { online: true, known: true, state: "connected", peer: null, errorCode: null };
  }
  const peer = getDaemonPeers().find((p) => p?.name === m) || null;
  if (!peer) {
    const listed = (getState().machines || []).some((x: any) => x?.name === m);
    return { online: false, known: listed, state: "offline", peer: null, errorCode: null };
  }
  const errCode = typeof peer.error_code === "string" && peer.error_code.trim() ? peer.error_code.trim() : null;
  if (peer.protocol_mismatch) {
    return { online: false, known: true, state: "mismatch", peer, errorCode: errCode || "protocol_mismatch" };
  }
  if (peer.state === "not_installed" || errCode === "not_installed") {
    return { online: false, known: true, state: "not_installed", peer, errorCode: errCode || "not_installed" };
  }
  if (peer.state === "needs_login" || errCode === "needs_login") {
    return { online: false, known: true, state: "needs_login", peer, errorCode: errCode || "needs_login" };
  }
  if (peer.state === "connected") {
    return { online: true, known: true, state: "connected", peer, errorCode: null };
  }
  if (peer.state === "connecting" || peer.state === "starting") {
    return { online: false, known: true, state: "connecting", peer, errorCode: errCode };
  }
  if (peer.state === "reconnecting") {
    return { online: false, known: true, state: "reconnecting", peer, errorCode: errCode };
  }
  if (peer.state === "unreachable") {
    return { online: false, known: true, state: "unreachable", peer, errorCode: errCode };
  }
  return { online: false, known: true, state: "offline", peer, errorCode: errCode };
}

export function isMachineOnline(machine: string | null | undefined): boolean {
  return getMachineHealth(machine).online;
}

export function getRememberedWorktreeMode(
  machine: string | null | undefined,
  folder: string | null | undefined
): "local" | "worktree" {
  const key = bindingPrefKey(machine, folder);
  const mode = getSettings().worktreeModeByBinding?.[key];
  return mode === "worktree" ? "worktree" : "local";
}

export function setRememberedWorktreeMode(
  machine: string | null | undefined,
  folder: string | null | undefined,
  mode: "local" | "worktree"
): void {
  const key = bindingPrefKey(machine, folder);
  if (!key || key === "local::") return;
  const cur = cloneStringMap(getSettings().worktreeModeByBinding);
  const nextVal: "local" | "worktree" = mode === "worktree" ? "worktree" : "local";
  if (cur[key] === nextVal) return;
  cur[key] = nextVal;
  updateSettings({ worktreeModeByBinding: cur as Record<string, "local" | "worktree"> });
}

export function getRememberedProjectMachine(projectId: string | null | undefined): string | null {
  const pid = String(projectId || "").trim();
  if (!pid) return null;
  const val = getSettings().lastMachineByProject?.[pid];
  return typeof val === "string" && val.trim() ? val.trim() : null;
}

export function setRememberedProjectMachine(
  projectId: string | null | undefined,
  bindingKey: string | null | undefined
): void {
  const pid = String(projectId || "").trim();
  const bk = String(bindingKey || "").trim();
  if (!pid || !bk) return;
  const cur = cloneStringMap(getSettings().lastMachineByProject);
  if (cur[pid] === bk) return;
  cur[pid] = bk;
  updateSettings({ lastMachineByProject: cur });
}

export function getRememberedLastAgent(): string | null {
  const uiAgent = getUi().lastAgent;
  if (typeof uiAgent === "string" && uiAgent.trim()) return uiAgent.trim();
  const diskAgent = getSettings().lastAgent;
  return typeof diskAgent === "string" && diskAgent.trim() ? diskAgent.trim() : null;
}

export function getRememberedScratchMachine(): string | null {
  const rem = getSettings().lastScratchMachine;
  if (!rem) return null;
  return isMachineOnline(rem) ? rem : null;
}

export function setRememberedScratchMachine(machine: string | null | undefined): void {
  const nextVal =
    machine && String(machine).trim() && String(machine).trim() !== "local" ? String(machine).trim() : null;
  if (getSettings().lastScratchMachine === nextVal) return;
  updateSettings({ lastScratchMachine: nextVal });
}

export function getRememberedBrowsePath(machine: string | null | undefined): string | null {
  const mk = normalizeMachineKey(machine);
  const val = getSettings().lastBrowsePathByMachine?.[mk];
  return typeof val === "string" && val.trim() ? val.trim() : null;
}

export function setRememberedBrowsePath(machine: string | null | undefined, rawPath: string | null | undefined): void {
  const mk = normalizeMachineKey(machine);
  const clean = String(rawPath || "").trim();
  if (!clean) return;
  const cur = cloneStringMap(getSettings().lastBrowsePathByMachine);
  if (cur[mk] === clean) return;
  cur[mk] = clean;
  updateSettings({ lastBrowsePathByMachine: cur });
}

export function isRelativeSnoozeDurationText(raw: string | null | undefined): boolean {
  const s = String(raw || "").trim();
  if (!s || /^(\d{1,2}):(\d{2})$/.test(s)) return false;
  return /^(\d+(?:\.\d+)?)\s*(m|min|mins|분|h|hr|hrs|시간|d|day|days|일)?$/i.test(s);
}

export function getRememberedCustomSnooze(): string {
  const v = getSettings().lastCustomSnooze;
  return isRelativeSnoozeDurationText(v) ? String(v).trim() : "45m";
}

export function setRememberedCustomSnooze(raw: string | null | undefined): void {
  const clean = String(raw || "").trim();
  if (!isRelativeSnoozeDurationText(clean)) return;
  if (getSettings().lastCustomSnooze === clean) return;
  updateSettings({ lastCustomSnooze: clean });
}

export function getFileViewerSoftWrap(): boolean {
  return getSettings().fileViewerSoftWrap !== false;
}

export function setFileViewerSoftWrap(val: boolean): void {
  const next = Boolean(val);
  if (getSettings().fileViewerSoftWrap === next) return;
  updateSettings({ fileViewerSoftWrap: next });
}

export function getRememberedRightPanelTab(): "diff" | "files" | "details" {
  const sTab = getSettings().rightPanelTab;
  if (sTab === "files" || sTab === "details" || sTab === "diff") return sTab;
  const uiTab = getUi().rightPanelTab;
  return uiTab === "files" || uiTab === "details" ? uiTab : "diff";
}

export function isProjectCollapsedLocal(projectKey: string): boolean {
  const k = String(projectKey || "").trim();
  if (!k) return false;
  const cols = getSettings().collapsedProjectKeys || [];
  return cols.includes(k);
}

export function toggleCollapsedProjectKey(projectKey: string): boolean {
  const k = String(projectKey || "").trim();
  if (!k) return false;
  const prev = Array.isArray(getSettings().collapsedProjectKeys) ? [...getSettings().collapsedProjectKeys] : [];
  const idx = prev.indexOf(k);
  let collapsed = false;
  if (idx >= 0) {
    prev.splice(idx, 1);
    collapsed = false;
  } else {
    prev.push(k);
    collapsed = true;
  }
  updateSettings({ collapsedProjectKeys: prev });
  return collapsed;
}

export function resetRememberedLocalPrefs(): KeepSettings {
  return updateSettings({
    lastMachineByProject: {},
    worktreeModeByBinding: {},
    lastAddProjectMachine: null,
    lastScratchMachine: null,
    lastBrowsePathByMachine: {},
    pinnedAgentsByMachine: {},
    seenInstalledAgentsByMachine: {},
    lastAgent: null,
    lastCustomSnooze: "45m",
  });
}

export function isShelfCollapsedLocal(shelfKey: string): boolean {
  const map = getSettings().collapsedShelves || { snoozed: true, settled: true };
  if (Object.hasOwn(map, shelfKey)) {
    return Boolean(map[shelfKey]);
  }
  return shelfKey === "snoozed" || shelfKey === "settled";
}

export function toggleShelfCollapsedLocal(shelfKey: string): boolean {
  const prev = { snoozed: true, settled: true, ...(getSettings().collapsedShelves || {}) };
  const nextVal = !isShelfCollapsedLocal(shelfKey);
  prev[shelfKey] = nextVal;
  updateSettings({ collapsedShelves: prev });
  return nextVal;
}

function normalizeUiState(rawUi: any): KeepUiState {
  const src = rawUi && typeof rawUi === "object" ? rawUi : {};
  return {
    ...DEFAULT_UI_STATE,
    ...src,
    collapsedSections: { ...(src.collapsedSections || {}) },
    undoStack: Array.isArray(src.undoStack) ? [...src.undoStack] : [],
    dismissedPeerAlerts: Array.isArray(src.dismissedPeerAlerts) ? [...src.dismissedPeerAlerts] : [],
    toast: src.toast ? { ...src.toast } : null,
  };
}

export function getUi(): KeepUiState {
  const snap = getActiveFrameSnapshot();
  if (snap && "ui" in snap.core) return snap.core.ui;
  let uiRaw = shared("keep.ui") as Record<string, unknown> | null | undefined;
  // Before the first UI change there is no `keep.ui`. Only a document from before the split still carries `ui`, and
  // a current revision key means a newer header wrote it.
  if ((!uiRaw || typeof uiRaw !== "object") && !isCachedStateCurrent()) {
    uiRaw = (shared("keep.state") as { ui?: Record<string, unknown> } | null | undefined)?.ui;
  }
  const res = normalizeUiState(uiRaw);
  if (snap) snap.core.ui = res;
  return res;
}

export function mutateUi(fn: (draft: KeepUiState) => KeepUiState | void): KeepUiState {
  const draft = getUi();
  const res = fn(draft);
  const next = normalizeUiState(res === undefined ? draft : res);
  setShared("keep.ui", next);
  return next;
}

type KeepCoreDomainState = {
  sessions: Record<string, SessionView>;
  projects: Record<string, ProjectMeta>;
  cleanup: KeepState["cleanup"];
  cleanupByMachine: Record<string, any>;
  machines: any[];
  activeHandoffs: Record<string, HandoffTransferView>;
};

type KeepDomainState = KeepCoreDomainState & {
  prCache: Record<string, any>;
  gitCache: Record<string, any>;
};

function isDefaultChildrenRollup(c: any): boolean {
  if (!c || typeof c !== "object") return true;
  return (
    !c.total &&
    !c.working &&
    !c.attention &&
    !c.failed &&
    !c.done &&
    !c.idle &&
    !c.hasActive &&
    !c.hasCrossProject &&
    (!c.highestStatus || c.highestStatus === "idle") &&
    !c.highestStatusKind &&
    !c.highestStatusMsg &&
    (!Array.isArray(c.items) || c.items.length === 0)
  );
}

function isDefaultSessionGuards(g: any): boolean {
  if (!g || typeof g !== "object") return true;
  return (
    g.canArchive !== false &&
    g.canAutoUnload !== false &&
    g.canAutoSettle !== false &&
    g.archiveBlockedReason == null &&
    !g.settleNeedsCascadeConfirm &&
    !g.activeChildCount
  );
}

function rehydrateSessionMap(raw: any): Record<string, SessionView> {
  const out: Record<string, SessionView> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [id, sess] of Object.entries(raw)) {
    if (!sess || typeof sess !== "object") {
      out[id] = sess as SessionView;
      continue;
    }
    const s = sess as Record<string, any>;
    const next: Record<string, any> = {
      ...s,
      id: s.id ?? id,
      spaceId: s.spaceId ?? "",
      machine: s.machine ?? null,
      revision: Number(s.revision) || 0,
      liveEpoch: Number(s.liveEpoch) || 0,
      title: s.title ?? "",
      titleSource: s.titleSource === "manual" ? "manual" : "auto",
      jsonlTitle: s.jsonlTitle ?? "",
      shelf: s.shelf || "active",
      residency: s.residency === "unloaded" ? "unloaded" : "live",
      settledWhileWorking: Boolean(s.settledWhileWorking),
      ownActivity: s.ownActivity || "idle",
      effectiveActivity: s.effectiveActivity || "idle",
      isWorkingEffective: Boolean(s.isWorkingEffective),
      hasBusyPane: Boolean(s.hasBusyPane),
      awaitingChildrenSince: s.awaitingChildrenSince ?? null,
      wake: s.wake ?? null,
      unread: Boolean(s.unread),
      seenTurn: Number(s.seenTurn) || 0,
      lastTurn: Number(s.lastTurn) || 0,
      turnStarts: Number(s.turnStarts) || 0,
      primaryAttention: s.primaryAttention ?? null,
      createdAt: Number(s.createdAt) || 0,
      updatedAt: Number(s.updatedAt) || 0,
      lastActivityAt: Number(s.lastActivityAt) || 0,
      children:
        s.children && typeof s.children === "object"
          ? { ...EMPTY_CHILDREN_ROLLUP, ...s.children, items: Array.isArray(s.children.items) ? s.children.items : [] }
          : { ...EMPTY_CHILDREN_ROLLUP, items: [] },
      recentFailedChildren: Array.isArray(s.recentFailedChildren) ? s.recentFailedChildren : [],
      guards:
        s.guards && typeof s.guards === "object"
          ? { ...EMPTY_SESSION_GUARDS, ...s.guards }
          : { ...EMPTY_SESSION_GUARDS },
      handoffLineage: s.handoffLineage ?? null,
      handoffBanner: s.handoffBanner ?? null,
    };
    if (s.snapshot && typeof s.snapshot === "object") {
      const snap = s.snapshot as Record<string, any>;
      const { dirty: _dirty, isWorktree: _isWorktree, aheadCount: _aheadCount, ...snapRest } = snap;
      next.snapshot = {
        ...snapRest,
        ...(snap.tabId !== undefined ? { tabId: snap.tabId } : {}),
        agent: snap.agent ?? "",
        machine: snap.machine ?? null,
        transcriptId: snap.transcriptId ?? "",
        pendingTranscriptId: snap.pendingTranscriptId ?? null,
        transcriptFile: snap.transcriptFile ?? "",
        transcriptFileExists: Boolean(snap.transcriptFileExists),
        cwd: snap.cwd ?? "",
        branch: snap.branch ?? null,
        isScratch: Boolean(snap.isScratch),
        title: snap.title ?? "",
        capturedAt: Number(snap.capturedAt) || 0,
      };
    }
    if (Array.isArray(s.trackedPrs)) {
      next.trackedPrs = s.trackedPrs.map((pr: any) =>
        pr && typeof pr === "object"
          ? {
              ...pr,
              title: pr.title ?? "",
              isDraft: Boolean(pr.isDraft),
              additions: Number(pr.additions) || 0,
              deletions: Number(pr.deletions) || 0,
              lastPushedAt: Number(pr.lastPushedAt) || 0,
            }
          : pr
      );
    }
    out[id] = next as SessionView;
  }
  return out;
}

function rehydrateProjectsMap(raw: any): Record<string, ProjectMeta> {
  const out: Record<string, ProjectMeta> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, proj] of Object.entries(raw)) {
    if (!proj || typeof proj !== "object") {
      out[k] = proj as ProjectMeta;
      continue;
    }
    const p = proj as Record<string, any>;
    out[k] = {
      ...p,
      key: p.key ?? k,
      folder: p.folder ?? "",
      name: p.name ?? "",
      machine: p.machine ?? null,
      customName: Boolean(p.customName),
      color: p.color ?? null,
      customColor: Boolean(p.customColor),
      faviconPath: p.faviconPath ?? "",
      faviconCheckedAt: Number(p.faviconCheckedAt) || 0,
      icon: p.icon ?? null,
      sortOrder: Number(p.sortOrder) || 0,
      createdAt: Number(p.createdAt) || 0,
      updatedAt: Number(p.updatedAt) || 0,
      archivedAt: p.archivedAt ?? null,
    } as ProjectMeta;
  }
  return out;
}

function rehydrateGitCacheMap(raw: any): Record<string, any> {
  const out: Record<string, any> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, gi] of Object.entries(raw)) {
    if (!gi || typeof gi !== "object") {
      out[k] = gi;
      continue;
    }
    const g = gi as Record<string, any>;
    out[k] = {
      ...g,
      cwd: g.cwd ?? "",
      machine: g.machine ?? null,
      checkedAt: Number(g.checkedAt) || 0,
      root: g.root ?? "",
      isWorktree: Boolean(g.isWorktree),
      dirty: Boolean(g.dirty),
      aheadCount: Number(g.aheadCount) || 0,
      aheadKnown: Boolean(g.aheadKnown),
    };
  }
  return out;
}

function rehydratePrCacheMap(raw: any): Record<string, any> {
  const out: Record<string, any> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, pr] of Object.entries(raw)) {
    if (!pr || typeof pr !== "object") {
      out[k] = pr;
      continue;
    }
    const p = pr as Record<string, any>;
    const { key: _k, folder: _f, name: _n, isDraft: _rawIsDraft, ...rest } = p;
    out[k] = {
      ...rest,
      root: rest.root ?? "",
      branch: rest.branch ?? "",
      machine: rest.machine ?? null,
      checkedAt: Number(rest.checkedAt) || 0,
      none: Boolean(rest.none),
      ...(typeof p.isDraft === "boolean" ? { isDraft: p.isDraft } : {}),
    };
  }
  return out;
}

function sanitizeCoreStateShape(raw: any): KeepCoreDomainState {
  if (raw && typeof raw === "object") {
    return {
      sessions: rehydrateSessionMap(raw.sessions),
      projects: rehydrateProjectsMap(raw.projects),
      cleanup: { lastRun: null, running: false, ...(raw.cleanup || {}) },
      cleanupByMachine: cloneShallowMap(raw.cleanupByMachine),
      machines: Array.isArray(raw.machines) ? raw.machines : [],
      activeHandoffs: cloneShallowMap(raw.activeHandoffs),
    };
  }
  return {
    sessions: {},
    projects: {},
    cleanup: { lastRun: null, running: false },
    cleanupByMachine: {},
    machines: [],
    activeHandoffs: {},
  };
}

function sanitizeDomainStateShape(raw: any): KeepDomainState {
  const core = sanitizeCoreStateShape(raw);
  return {
    ...core,
    prCache: rehydratePrCacheMap(raw?.prCache),
    gitCache: rehydrateGitCacheMap(raw?.gitCache),
  };
}

/**
 * Whether the parsed state this mod holds is still the published one. `shared("keep.state")` copies the whole
 * document (100+ KB) into this VM on every call, so renders compare the small `keep.stateRev` key first.
 */
function isCachedStateCurrent(): boolean {
  return _cachedDomainState !== null && _cachedStateRev > 0 && shared(STATE_REV_KEY) === _cachedStateRev;
}

/** The monotonic revision embedded in `keep.state._rev`, so views can cache derived models. */
export function readStateRev(): number {
  if (isCachedStateCurrent()) return _cachedStateRev;
  const raw = shared("keep.state") as Record<string, unknown> | null | undefined;
  if (raw && typeof raw === "object") {
    const embedded = Number(raw._rev) || 0;
    if (embedded > 0) return embedded;
  }
  return Number(shared(STATE_REV_KEY)) || 0;
}

/**
 * Fetches dormant terminal preview lines on demand via `session.preview` RPC
 * so multi-KB previews are never replicated into `shared.json`.
 */
export async function fetchSessionPreview(
  tabId: string | null | undefined,
  machine: string | null = null,
  tail = DORMANT_PREVIEW_LINES
): Promise<{ lines: string[]; capturedAt: number | null } | null> {
  const id = String(tabId || "").trim();
  if (!id) return { lines: [], capturedAt: null };
  const params: Record<string, unknown> = { tabId: id, tail };
  if (machine) params.machine = machine;
  const res = await sendDaemonRpc<{ lines?: unknown; capturedAt?: unknown }>((client) =>
    client.request("session.preview", params, { timeoutMs: 6000 })
  );
  if (!res) return null;
  const lines = Array.isArray(res.lines) ? res.lines.map((l) => String(l)) : [];
  const capturedAt = typeof res.capturedAt === "number" ? res.capturedAt : null;
  return { lines, capturedAt };
}

function compactSessionSnapshotForWire(snap: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(snap as Record<string, unknown>)) {
    if (k === "previewLines" || k === "secondaryPanes" || k === "paneLayout") continue;
    if (v === null || v === undefined || v === false || v === "" || v === 0) continue;
    out[k] = v;
  }
  return out;
}

function compactSessionsForShared(sessions: Record<string, SessionView>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [id, sess] of Object.entries(sessions || {})) {
    if (!sess || typeof sess !== "object") {
      out[id] = sess;
      continue;
    }
    const s = sess as Record<string, any>;
    const archived = s.shelf === "archived" || s.archivedAt != null;
    const wire: Record<string, any> = {};
    for (const [k, v] of Object.entries(s)) {
      if (v === null || v === undefined) continue;
      if (k === "snapshot") {
        wire.snapshot = v && typeof v === "object" ? compactSessionSnapshotForWire(v) : v;
        continue;
      }
      if (k === "children") {
        if (!isDefaultChildrenRollup(v)) wire.children = v;
        continue;
      }
      if (k === "guards") {
        if (!isDefaultSessionGuards(v)) wire.guards = v;
        continue;
      }
      if (k === "recentFailedChildren") {
        if (Array.isArray(v) && v.length > 0 && !archived) wire.recentFailedChildren = v;
        continue;
      }
      if (k === "trackedPrs") {
        // Keep `trackedPrs` array (even `[]`) on non-archived sessions so `branchPrOwnershipKnown` stays true;
        // omit only on archived rows which never render tracked PR pills.
        if (!archived && Array.isArray(v)) {
          wire.trackedPrs = v.map((pr: any) => {
            if (!pr || typeof pr !== "object") return pr;
            const cp: Record<string, unknown> = { repo: pr.repo, branch: pr.branch };
            if (pr.number != null) cp.number = pr.number;
            if (pr.state) cp.state = pr.state;
            if (pr.url) cp.url = pr.url;
            if (pr.title) cp.title = pr.title;
            if (pr.isDraft) cp.isDraft = true;
            if (pr.additions) cp.additions = pr.additions;
            if (pr.deletions) cp.deletions = pr.deletions;
            if (pr.lastPushedAt) cp.lastPushedAt = pr.lastPushedAt;
            if (pr.causedSettleAt != null) cp.causedSettleAt = pr.causedSettleAt;
            return cp;
          });
        }
        continue;
      }
      if (archived && (k === "wake" || k === "primaryAttention")) continue;
      if (
        (v === false &&
          (k === "settledWhileWorking" || k === "isWorkingEffective" || k === "hasBusyPane" || k === "unread")) ||
        (v === 0 &&
          (k === "seenTurn" || k === "lastTurn" || k === "turnStarts" || k === "revision" || k === "liveEpoch")) ||
        (v === "" && (k === "jsonlTitle" || k === "spaceId" || k === "title"))
      ) {
        continue;
      }
      wire[k] = v;
    }
    out[id] = wire;
  }
  return out;
}

function compactProjectsForShared(projects: Record<string, ProjectMeta>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, proj] of Object.entries(projects || {})) {
    if (!proj || typeof proj !== "object") {
      out[k] = proj;
      continue;
    }
    const wire: Record<string, unknown> = {};
    for (const [pk, pv] of Object.entries(proj as Record<string, unknown>)) {
      if (pv === null || pv === undefined || pv === false || pv === "" || pv === 0) continue;
      wire[pk] = pv;
    }
    out[k] = wire;
  }
  return out;
}

function compactDomainStateForShared(cleanState: KeepDomainState): KeepDomainState {
  const activeFolders = new Set<string>();
  const activeBranches = new Set<string>();
  for (const proj of Object.values(cleanState.projects || {})) {
    if (proj && proj.archivedAt == null && proj.folder) {
      activeFolders.add(normalizeFolderPath(proj.folder));
    }
  }
  for (const sess of Object.values(cleanState.sessions || {})) {
    if (!sess || sess.archivedAt != null || sess.shelf === "archived") continue;
    const cwd = sess.snapshot?.cwd;
    if (cwd) activeFolders.add(normalizeFolderPath(cwd));
    const br = typeof sess.snapshot?.branch === "string" ? sess.snapshot.branch.trim() : "";
    if (br) activeBranches.add(br);
    if (Array.isArray(sess.trackedPrs)) {
      for (const pr of sess.trackedPrs) {
        const pbr = typeof pr?.branch === "string" ? pr.branch.trim() : "";
        if (pbr) activeBranches.add(pbr);
      }
    }
  }

  const gitCache: Record<string, any> = {};
  for (const [k, gi] of Object.entries(cleanState.gitCache || {})) {
    if (!gi || typeof gi !== "object") continue;
    const cwdNorm = gi.cwd ? normalizeFolderPath(String(gi.cwd)) : "";
    const canonNorm = gi.canonicalCwd ? normalizeFolderPath(String(gi.canonicalCwd)) : "";
    if (gi.isGit === false && !activeFolders.has(cwdNorm) && !activeFolders.has(canonNorm)) {
      continue;
    }
    const wireGi: Record<string, unknown> = {};
    for (const [gk, gv] of Object.entries(gi as Record<string, unknown>)) {
      if (gv === null || gv === undefined || (gv === false && gk !== "isGit") || gv === 0 || gv === "") continue;
      wireGi[gk] = gv;
    }
    gitCache[k] = wireGi;
  }

  const prCache: Record<string, any> = {};
  for (const [k, pr] of Object.entries(cleanState.prCache || {})) {
    if (!pr || typeof pr !== "object") continue;
    const stateUpper = typeof pr.state === "string" ? pr.state.toUpperCase() : "";
    const branch = typeof pr.branch === "string" ? pr.branch.trim() : "";
    const isKeepOpen = !pr.none && stateUpper === "OPEN";
    if (!isKeepOpen && (!branch || !activeBranches.has(branch))) {
      continue;
    }
    const wirePr: Record<string, unknown> = {};
    for (const [pk, pv] of Object.entries(pr as Record<string, unknown>)) {
      if (pv === null || pv === undefined || (pv === false && pk !== "isDraft") || pv === "") continue;
      wirePr[pk] = pv;
    }
    prCache[k] = wirePr;
  }

  return {
    sessions: compactSessionsForShared(cleanState.sessions),
    projects: compactProjectsForShared(cleanState.projects),
    cleanup: cleanState.cleanup,
    cleanupByMachine: cleanState.cleanupByMachine,
    prCache,
    gitCache,
    machines: cleanState.machines,
    activeHandoffs: cleanState.activeHandoffs,
  };
}

function rawDomainState(): KeepDomainState {
  if (_stateBatchDepth > 0 && _stateBatchDraft) {
    return _stateBatchDraft;
  }
  if (isCachedStateCurrent()) return _cachedDomainState!;
  const raw = shared("keep.state") as Record<string, unknown> | null | undefined;
  const rev =
    raw && typeof raw === "object" && Number(raw._rev) > 0 ? Number(raw._rev) : Number(shared(STATE_REV_KEY)) || 0;
  if (rev > 0 && rev === _cachedStateRev && _cachedDomainState !== null) {
    return _cachedDomainState;
  }
  const parsed = sanitizeDomainStateShape(raw);
  if (rev > 0) {
    _cachedStateRev = rev;
    _cachedDomainState = parsed;
  }
  return parsed;
}

function commitDomainStateToShared(cleanState: KeepDomainState): void {
  const lightState = compactDomainStateForShared(cleanState);
  const serialized = JSON.stringify(lightState);
  const curRev = readStateRev();
  if (serialized === _lastWrittenStateJson && curRev > 0 && curRev === _lastWrittenStateRev) {
    return;
  }
  const nextRev = Math.max(curRev, _nextStateRev) + 1;
  _nextStateRev = nextRev;
  const nextState = sanitizeDomainStateShape(lightState);
  // The key goes first: if the watchdog stops this call between the writes, readers see a revision they do not
  // hold and read the document. The other order could leave them on their old copy. Older keep-header builds write
  // only the document, but clear the key when they start.
  setShared(STATE_REV_KEY, nextRev);
  setShared("keep.state", { ...lightState, _rev: nextRev });
  // Only a finished commit counts as written; otherwise a retry of the same state would be skipped as a duplicate.
  _cachedStateRev = nextRev;
  _cachedDomainState = nextState;
  _lastWrittenStateJson = serialized;
  _lastWrittenStateRev = nextRev;
}

function withStateBatch(fn: () => void, cx: KeepCx | Record<string, any> | null = null): void {
  // Top-level sync boundaries own `withStateBatch`. If a prior turn aborted mid-batch
  // (e.g., QuickJS watchdog `interrupted` skipping `finally`), it may have already
  // advanced `_lastSeqByCore`; invalidate cursors and trigger a full resync instead of
  // silently accepting subsequent events or delta-syncing past dropped updates.
  if (recoverInterruptedStateBatch(cx)) {
    return;
  }
  const seqBefore = new Map(_lastSeqByCore);
  let finished: KeepDomainState | null = null;
  let dirty = false;
  let completed = false;
  try {
    const raw = rawDomainState();
    _stateBatchDraft = {
      sessions: cloneSessionsMap(raw.sessions),
      projects: cloneShallowMap(raw.projects),
      cleanup: { ...(raw.cleanup || {}) },
      cleanupByMachine: cloneShallowMap(raw.cleanupByMachine),
      prCache: { ...(raw.prCache || {}) },
      gitCache: { ...(raw.gitCache || {}) },
      machines: Array.isArray(raw.machines) ? [...raw.machines] : [],
      activeHandoffs: cloneShallowMap(raw.activeHandoffs),
    };
    _stateBatchDirty = false;
    _stateBatchDepth = 1;
    fn();
    completed = true;
  } finally {
    finished = _stateBatchDraft;
    dirty = _stateBatchDirty;
    _stateBatchDepth = 0;
    _stateBatchDraft = null;
    _stateBatchDirty = false;
    if (!completed) {
      _lastSeqByCore.clear();
      for (const [k, v] of seqBefore) _lastSeqByCore.set(k, v);
      triggerLiveGapResync(cx);
    }
  }
  if (completed && finished && dirty) {
    _stateBatchCommitPending = true;
    try {
      commitDomainStateToShared(sanitizeDomainStateShape(finished));
    } catch (err) {
      _lastSeqByCore.clear();
      for (const [k, v] of seqBefore) _lastSeqByCore.set(k, v);
      triggerLiveGapResync(cx);
      throw err;
    } finally {
      _stateBatchCommitPending = false;
    }
  }
}

export function getState(): KeepState {
  const snap = _stateBatchDepth === 0 ? getActiveFrameSnapshot() : null;
  if (snap && "state" in snap.core) return snap.core.state;
  const raw = rawDomainState();
  const ui = getUi();
  const flightUi = derivedFlightMaps();
  const queue = readRpcOutbox();
  const { sessions, projects } = applyPendingIntents(raw.sessions, raw.projects, queue, flightUi);
  const res: KeepState = {
    sessions,
    projects,
    ui: {
      ...ui,
      unloadingByTab: flightUi.unloadingByTab,
      resumingByTab: flightUi.resumingByTab,
      checkingResult:
        flightUi.checkingResult ||
        queue.some((entry) => entry.phase === "sent-unknown" && !SILENT_OUTBOX_METHODS.has(entry.method)),
    },
    cleanup: raw.cleanup,
    cleanupByMachine: raw.cleanupByMachine,
    prCache: raw.prCache,
    gitCache: raw.gitCache,
    machines: raw.machines,
    activeHandoffs: raw.activeHandoffs,
  };
  if (snap) snap.core.state = res;
  return res;
}

function cloneSessionsMap(raw: Record<string, SessionView> | null | undefined): Record<string, SessionView> {
  const out: Record<string, SessionView> = {};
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

function cloneShallowMap<T extends Record<string, any>>(raw: T | null | undefined): Record<string, any> {
  const out: Record<string, any> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const k of Object.keys(raw)) {
    const v = raw[k];
    out[k] = v && typeof v === "object" && !Array.isArray(v) ? { ...v } : v;
  }
  return out;
}

export function mutateState(fn: (draft: KeepState) => KeepState | void): KeepState {
  const raw = rawDomainState();
  const startUi = getUi();
  const uiSnapshot = JSON.stringify(startUi);
  const draft: KeepState = {
    sessions: cloneSessionsMap(raw.sessions),
    projects: cloneShallowMap(raw.projects),
    ui: normalizeUiState(startUi),
    cleanup: { ...(raw.cleanup || {}) },
    cleanupByMachine: cloneShallowMap(raw.cleanupByMachine),
    prCache: { ...(raw.prCache || {}) },
    gitCache: { ...(raw.gitCache || {}) },
    machines: Array.isArray(raw.machines) ? [...raw.machines] : [],
    activeHandoffs: cloneShallowMap(raw.activeHandoffs),
  };
  const res = fn(draft);
  const next = res === undefined ? draft : res;
  if (next.ui && JSON.stringify(next.ui) !== uiSnapshot) {
    setShared("keep.ui", normalizeUiState(next.ui));
  }
  const cleanState = sanitizeDomainStateShape(next);
  if (_stateBatchDepth > 0) {
    _stateBatchDraft = cleanState;
    _stateBatchDirty = true;
    return { ...cleanState, ui: getUi() };
  }
  commitDomainStateToShared(cleanState);
  return { ...cleanState, ui: getUi() };
}

export function batchMutateCache({
  gitUpdates = null,
  prUpdates = null,
}: {
  gitUpdates?: Record<string, any> | null;
  prUpdates?: Record<string, any> | null;
} = {}): KeepState | null {
  const gitKeys = gitUpdates ? Object.keys(gitUpdates) : [];
  const prKeys = prUpdates ? Object.keys(prUpdates) : [];
  if (gitKeys.length === 0 && prKeys.length === 0) return null;
  if (_stateBatchDepth > 0 && _stateBatchDraft) {
    if (gitUpdates) {
      for (const k of gitKeys) _stateBatchDraft.gitCache[k] = gitUpdates[k];
    }
    if (prUpdates) {
      for (const k of prKeys) _stateBatchDraft.prCache[k] = prUpdates[k];
    }
    _stateBatchDirty = true;
    return { ..._stateBatchDraft, ui: getUi() };
  }
  return mutateState((d) => {
    if (gitUpdates) {
      for (const k of gitKeys) d.gitCache[k] = gitUpdates[k];
    }
    if (prUpdates) {
      for (const k of prKeys) d.prCache[k] = prUpdates[k];
    }
  });
}

export function setUi(patch: Partial<KeepUiState> | null | undefined): KeepUiState {
  return mutateUi((ui) => ({ ...ui, ...(patch || {}) }));
}

export function syncToastTimer(cx: KeepCx | Record<string, any> | null = null): void {
  if (typeof checking === "function" && checking()) return;
  const toast = getUi().toast;
  if (!toast) {
    if (_cancelToastTimer) {
      _cancelToastTimer();
      _cancelToastTimer = null;
    }
    _toastScheduledId = null;
    return;
  }
  const expiresAt = Number(toast.expiresAt) || (Number(toast.createdAt) || Date.now()) + 5000;
  const remaining = expiresAt - Date.now();
  if (remaining <= 0) {
    clearToast();
    try {
      cx?.notify?.();
    } catch {}
    return;
  }
  if (_cancelToastTimer && _toastScheduledId === toast.id) return;
  if (_cancelToastTimer) {
    _cancelToastTimer();
    _cancelToastTimer = null;
  }
  const tid = toast.id;
  _toastScheduledId = tid;
  _cancelToastTimer = scheduleSafeTimer(
    remaining,
    () => {
      _cancelToastTimer = null;
      _toastScheduledId = null;
      if (getUi().toast?.id === tid) {
        clearToast();
        try {
          cx?.notify?.();
        } catch {}
      }
    },
    cx ? makeTimerProviderFromCx(cx) : null
  );
}

export function showToast(message: string, undoAction: Record<string, any> | null = null): void {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  if (_cancelToastTimer) {
    _cancelToastTimer();
    _cancelToastTimer = null;
  }
  _toastScheduledId = null;
  const now = Date.now();
  setUi({ toast: { id, message, undoAction, createdAt: now, expiresAt: now + 5000 } });
  syncToastTimer(null);
}

/** What the undo strip says now, or null. */
export function toastMessage(): string | null {
  const ui = getUi();
  return ui.toast?.message ?? (ui.checkingResult ? t("toast.checkingResult") : null);
}

/** The undo strip's content. The sidebar shows it, and the status bar while the sidebar is hidden. */
export function renderToastStrip(c: ThemePalette, h: number): Element {
  const toast = getUi().toast;
  return h_flex()
    .w_full()
    .h_full()
    .min_w(0)
    .gap(8)
    .items_stretch()
    .justify_between()
    .child(
      h_flex()
        .flex_1()
        .min_w(0)
        .items_center()
        .child(flexTruncateText(toastMessage() || "", { size: UI.fsSub, color: c.fg }))
    )
    .when(Boolean(toast), (el) =>
      el.child(
        h_flex()
          .flex_none()
          .h_full()
          .gap(0)
          .items_stretch()
          .when(Boolean(toast?.undoAction), (e2) =>
            e2.child(
              zedBtn(c, { id: "sb-toast-undo", label: t("common.undo"), flush: true, onClick: () => handleUndoToast() })
            )
          )
          .child(
            zedIconBtn(c, {
              id: "sb-toast-x",
              icon: "x",
              tip: t("common.dismiss"),
              size: h,
              flush: true,
              onClick: () => clearToast(),
            })
          )
      )
    );
}

export function clearToast(): void {
  if (_cancelToastTimer) {
    _cancelToastTimer();
    _cancelToastTimer = null;
  }
  _toastScheduledId = null;
  setUi({ toast: null });
}

// =========================================================================
// Session notifications: which session changed to what, in two lines
// =========================================================================

export type SessionToastStatus = "approve" | "input" | "plan" | "fail" | "done" | "woke";

const SESSION_TOAST_COLOR: Record<SessionToastStatus, "blocked" | "indigo" | "violet" | "error" | "done"> = {
  approve: "blocked",
  input: "indigo",
  plan: "violet",
  fail: "error",
  done: "done",
  woke: "blocked",
};

const ATTENTION_LIVE_STATUSES: Record<string, true> = {
  pending_approval: true,
  awaiting_input: true,
  failed: true,
  plan_ready: true,
};

type ChildAgentRef = ChildAgentView | null | undefined;

const SESSION_TOAST_KEY: Record<SessionToastStatus, string> = {
  approve: "toast.status.approve",
  input: "toast.status.input",
  plan: "toast.status.plan",
  fail: "toast.status.fail",
  done: "toast.status.done",
  woke: "toast.status.woke",
};

const SUBAGENT_TOAST_KEY: Partial<Record<SessionToastStatus, string>> = {
  approve: "toast.subagent.approve",
  input: "toast.subagent.input",
  plan: "toast.subagent.plan",
  fail: "toast.subagent.fail",
};

export interface SessionToast {
  tabId: string;
  title: string;
  parentTitle?: string | null;
  isSubAgent?: boolean;
  status: SessionToastStatus;
  phrase: string;
  place: string;
  agent: AgentDef;
  colorKey: (typeof SESSION_TOAST_COLOR)[SessionToastStatus];
}

function sessionStatusFromLive(liveStatus: string | null | undefined): SessionToastStatus | null {
  switch (liveStatus) {
    case "pending_approval":
      return "approve";
    case "awaiting_input":
      return "input";
    case "plan_ready":
      return "plan";
    case "failed":
      return "fail";
    default:
      return null;
  }
}

/** The agent's reported kind (question, permission, plan). herdr-app flattens a terminal's `status`
 *  to a word and keeps the agent's report, kind included, under `report`. */
function terminalStatusKind(
  term: Record<string, any> | null | undefined,
  agent: Record<string, any> | null = null
): string {
  return String(term?.report?.kind ?? term?.status_kind ?? term?.status?.kind ?? agent?.status_kind ?? "")
    .trim()
    .toLowerCase();
}

/**
 * Reads a host agent alert (`agent.focus` toast): level "error" means the agent became
 * blocked or errored, anything else means it finished. `settled` turns true once the
 * terminal record agrees with the alert, so the toast can stop re-reading a status that
 * moves on after the person answers.
 */
export function hostAlertStatus(
  level: string | null | undefined,
  term: Record<string, any> | null | undefined
): { status: SessionToastStatus; settled: boolean } {
  if (level !== "error") return { status: "done", settled: true };
  const raw = typeof term?.status === "object" && term?.status !== null ? term.status.state : term?.status;
  if (raw === "error") return { status: "fail", settled: true };
  const kind = terminalStatusKind(term);
  const settled = raw === "blocked";
  if (kind === "question" || kind === "awaiting_input") return { status: "input", settled };
  if (kind === "plan" || kind === "plan_ready") return { status: "plan", settled };
  return { status: "approve", settled };
}

/**
 * Whether keep-toast should drop a host "finished" alert from `terminal`: the parent's sub-agents are
 * still working, so with `childAwaitMode: "auto"` (or a wait turned on by hand) the thread is not done.
 * Returns the tab to remember, or null to show the alert. Dropping is never lossy: `syncSessionNotices`
 * announces the parent once its wait ends, or right away if the daemon never starts one.
 */
export function holdHostDoneAlert(terminal: string | null | undefined): string | null {
  if (!terminal) return null;
  const tabId = findTabForTerminal(terminal);
  const view = tabId ? rawDomainState().sessions?.[tabId] : null;
  if (!tabId || !view || view.shelf !== "active" || findChildInSession(view, terminal)) return null;
  if (view.awaitingChildrenSince != null) return tabId;
  if (getMachineSettings(view.machine ?? null).childAwaitMode === "manual") return null;
  const ch = view.children;
  return ch && ch.working > 0 && ch.attention === 0 && ch.failed === 0 ? tabId : null;
}

/** Remembers a dropped host alert until the daemon's wait or a Keep notice takes over. */
export function rememberHeldDoneAlert(tabId: string): void {
  const held = { ...((shared("keep.heldDoneAlerts") as Record<string, number> | null) || {}) };
  held[tabId] = Date.now();
  setShared("keep.heldDoneAlerts", held);
}

/**
 * Announces each dropped host alert once its thread is really done: the parent no longer works, the
 * daemon's wait (if any) has released, and its sub-agents finished, or are still running after the
 * parent's machine hysteresis + 4s with no wait (another pane kept it busy, or the wait was cleared).
 * Only alerts keep-toast actually dropped are announced, so a host toast that showed is never repeated.
 */
function settleHeldDoneAlerts(
  sessions: Record<string, SessionView>,
  now: number
): { notices: SessionNotice[]; recheckAt: number | null } {
  const held = (shared("keep.heldDoneAlerts") as Record<string, number> | null) || null;
  if (!held) return { notices: [], recheckAt: null };
  const keep: Record<string, number> = {};
  const notices: SessionNotice[] = [];
  let recheckAt: number | null = null;
  for (const [tabId, at] of Object.entries(held)) {
    const view = sessions?.[tabId];
    if (!view || view.shelf !== "active") continue;
    if (view.awaitingChildrenSince != null || view.isWorkingEffective) {
      keep[tabId] = at;
      continue;
    }
    const waitMs = (Number(getMachineSettings(view.machine ?? null).workingHysteresisMs) || 0) + 4000;
    const childrenBusy = (view.children?.working || 0) > 0 && !view.children?.attention && !view.children?.failed;
    if (childrenBusy && now - at < waitMs) {
      keep[tabId] = at;
      // Nothing else may change before the deadline: the caller re-runs the sync then.
      recheckAt = recheckAt == null ? at + waitMs : Math.min(recheckAt, at + waitMs);
      continue;
    }
    notices.push({ tabId, status: "done", subAgent: false, terminal: null });
  }
  if (Object.keys(keep).length !== Object.keys(held).length) {
    setShared("keep.heldDoneAlerts", Object.keys(keep).length ? keep : null);
  }
  return { notices, recheckAt };
}

function findChildInSession(view: SessionView | null | undefined, address: string): ChildAgentView | null {
  if (!view || !address) return null;
  return (
    view?.children?.items?.find((c: ChildAgentView) => c?.address === address) ||
    view?.recentFailedChildren?.find((c: ChildAgentView) => c?.address === address) ||
    null
  );
}

function findTabForTerminal(address: string): string | null {
  const pane = panes().find((p) => p.terminal === address);
  if (pane?.tab) return pane.tab;
  for (const view of Object.values(rawDomainState().sessions)) {
    if (findChildInSession(view, address)) return view.id || null;
  }
  return null;
}

function resolveChildToastIdentity({
  view,
  terminal,
  termMap,
  agentMap,
  childName,
  childAgent,
}: {
  view: SessionView | null | undefined;
  terminal: string | null;
  termMap: Map<string, any>;
  agentMap: Map<string, any>;
  childName: string | null;
  childAgent: string | null;
}): { child: ChildAgentView | null; name: string; agent: AgentDef } | null {
  const child = terminal ? findChildInSession(view, terminal) : null;
  const term = terminal ? termMap.get(terminal) : null;
  const agentRec = terminal ? agentMap.get(terminal) : null;
  const tProg = readProgramMeta(term?.program);

  const kind =
    detectAgentKind(child?.agent) ||
    detectAgentKind(term?.report?.app) ||
    detectAgentKind(agentRec?.app) ||
    detectAgentKind(agentRec?.program?.key) ||
    detectAgentKind(tProg.agent ? tProg.name || tProg.key : "") ||
    detectAgentKind(term?.labels?.["keep.agent"]) ||
    detectAgentKind(term?.agent) ||
    detectAgentKind(tProg.name || tProg.key) ||
    detectAgentKind(childAgent) ||
    (child?.agent === "shell" || tProg.shell || childAgent === "shell" ? "shell" : null);

  const normalizeName = (raw: unknown): string | null => {
    const s = String(raw || "").trim();
    if (!s || s.toLowerCase() === "shell") return null;
    if (kind && AGENT_DEFS[kind] && s.toLowerCase() === kind) return AGENT_DEFS[kind].name;
    return s;
  };

  const liveName =
    normalizeName(child?.name) ||
    normalizeName(child?.title) ||
    normalizeName(term?.name) ||
    normalizeName(cleanHarnessTitle(term?.title, { cwd: term?.cwd })) ||
    normalizeName(cleanHarnessTitle(term?.report?.title, { cwd: term?.cwd })) ||
    normalizeName(term?.labels?.name);

  const wireAddr = (child?.wireAddress || terminal || "").split("/").pop();
  const snapName = normalizeName(childName);
  const usableSnapName = snapName && snapName !== wireAddr && snapName !== "Terminal" ? snapName : null;

  let name = liveName || usableSnapName || (kind && AGENT_DEFS[kind] ? AGENT_DEFS[kind].name : null);
  if (!name) {
    const reportApp = normalizeName(term?.report?.app);
    if (reportApp) {
      name = reportApp;
    } else if (!tProg.shell && tProg.name && tProg.name !== "shell") {
      name = tProg.name;
    } else if (kind === "shell") {
      name = "Terminal";
    } else if (snapName) {
      name = snapName;
    }
  }

  if (!name && !kind) return null;
  const agent = agentMeta(kind);
  return { child, name: name || agent.name, agent };
}

/** Session title, colored status phrase, project (plus machine when remote) and agent for a toast. */
export function describeSessionToast({
  terminal = null,
  tabId = null,
  status,
  subAgent = false,
  childName = null,
  childAgent = null,
}: {
  terminal?: string | null;
  tabId?: string | null;
  status: SessionToastStatus;
  subAgent?: boolean;
  childName?: string | null;
  childAgent?: string | null;
}): SessionToast | null {
  const id = tabId || (terminal ? findTabForTerminal(terminal) : null);
  if (!id) return null;
  const sp = spaces().find((s) => s.tabs?.some((tb) => tb.id === id));
  const tab = sp?.tabs?.find((tb) => tb.id === id);
  if (!sp || !tab) return null;
  const st = getState();
  const s = getSettings();
  const tabPanes = panes().filter((p) => p.tab === id);
  const termMap = new Map(terminals().map((tm) => [tm.address, tm]));
  const agentMap = new Map(agents().map((a) => [a.address, a]));
  const view = lookupSessionView(st.sessions, id);
  const info = resolveSessionView(tab, sp, view, s, st, tabPanes, termMap, agentMap);
  const proj = resolveEffectiveProject(sp, info.gitInfo, s.sidebarProjectGroupingMode);
  const projectName = proj.isScratch ? t("common.noProject") : String(proj.name || sp.name || "");
  const genericTitle =
    !info.title ||
    info.isUntitled ||
    info.title === projectName ||
    info.title === sp.name ||
    /^Thread \d+$/.test(info.title);
  const parentTitle = genericTitle ? t("toast.newSession", { agent: info.agent.name }) : info.title;
  const rawView = lookupSessionView(rawDomainState().sessions, id) || view;
  const isChild =
    Boolean(subAgent) ||
    (Boolean(terminal) &&
      !tabPanes.some((p) => p.terminal === terminal) &&
      Boolean(findChildInSession(rawView, terminal!)));
  const statusKey = isChild ? SUBAGENT_TOAST_KEY[status] || SESSION_TOAST_KEY[status] : SESSION_TOAST_KEY[status];

  if (isChild) {
    const childIdentity = resolveChildToastIdentity({
      view: rawView,
      terminal,
      termMap,
      agentMap,
      childName,
      childAgent,
    });
    if (childIdentity) {
      const childProj =
        childIdentity.child?.isCrossProject && childIdentity.child?.projectName
          ? childIdentity.child.projectName
          : projectName;
      const childMachine = childIdentity.child ? childIdentity.child.machine : info.machine;
      const machine = childMachine === UNRESOLVED_MACHINE ? t("common.unresolvedMachine") : childMachine;
      return {
        tabId: id,
        title: childIdentity.name,
        parentTitle: childIdentity.name !== parentTitle ? parentTitle : null,
        isSubAgent: true,
        status,
        phrase: t(statusKey),
        place: machine ? `${childProj} · ${machine}` : childProj,
        agent: childIdentity.agent,
        colorKey: SESSION_TOAST_COLOR[status],
      };
    }
  }

  return {
    tabId: id,
    title: parentTitle,
    parentTitle: null,
    isSubAgent: false,
    status,
    phrase: t(statusKey),
    place: info.machine ? `${projectName} · ${info.machine}` : projectName,
    agent: info.agent,
    colorKey: SESSION_TOAST_COLOR[status],
  };
}

export interface SessionNotice {
  tabId: string;
  status: SessionToastStatus;
  subAgent: boolean;
  terminal: string | null;
}

function parseNoticeSig(raw: string | undefined): {
  baseSig: string;
  woke: boolean;
  wokeSeq: number;
  snoozed: boolean;
} {
  if (!raw) return { baseSig: "", woke: false, wokeSeq: 0, snoozed: false };
  if (raw === "snoozed") return { baseSig: "", woke: false, wokeSeq: 0, snoozed: true };
  if (raw === "woke") return { baseSig: "woke", woke: true, wokeSeq: 0, snoozed: false };
  if (raw.startsWith("woke:")) {
    const pipeIdx = raw.indexOf("|");
    const seqStr = pipeIdx >= 0 ? raw.slice(5, pipeIdx) : raw.slice(5);
    const baseSig = pipeIdx >= 0 ? raw.slice(pipeIdx + 1) : "woke";
    return { baseSig, woke: true, wokeSeq: Number(seqStr) || 0, snoozed: false };
  }
  if (raw.startsWith("woke|")) return { baseSig: raw.slice(5), woke: true, wokeSeq: 0, snoozed: false };
  return { baseSig: raw, woke: false, wokeSeq: 0, snoozed: false };
}

function formatNoticeSig(baseSig: string, wakeSeq: number | null): string {
  const wokePrefix = wakeSeq != null ? (wakeSeq > 0 ? `woke:${wakeSeq}` : "woke") : "";
  if (baseSig) return wokePrefix ? `${wokePrefix}|${baseSig}` : baseSig;
  return wokePrefix;
}

/**
 * Finds session changes the host does not announce itself: a sub-agent needing the person
 * (the host stays quiet for sub-agents) and a snooze running out. `prev` maps every known
 * tab to its last signature, encoding remembered wake state (`woke:<seq>` prefix) separately from
 * the active notice identity so `SessionView` remains the single atomic truth source
 * and clearing an alert never emits a delayed `"woke"` toast. Tabs seen for the first time
 * only set a baseline, so a restart, a newly connected machine, or a fresh sync never replays
 * old news.
 */
export function diffSessionNotices(
  prev: Record<string, string> | null,
  sessions: Record<string, SessionView>
): { next: Record<string, string>; notices: SessionNotice[] } {
  const next: Record<string, string> = {};
  const notices: SessionNotice[] = [];
  for (const [tabId, view] of Object.entries(sessions || {})) {
    if (!view || typeof view !== "object") continue;
    const known = Boolean(prev && tabId in prev);
    const prevState = parseNoticeSig(prev?.[tabId]);
    const attn = view.primaryAttention;
    const eff = view.effectiveActivity;
    const childStatus = attn?.source === "child" ? sessionStatusFromLive(attn.kind || eff) : null;
    const selfAttention = Boolean(attn && attn.source === "self" && ATTENTION_LIVE_STATUSES[attn.kind || eff || ""]);
    const timerWakeSeq = view.wake?.origin?.kind === "timer_expired" ? Number(view.wake.seq) || 0 : null;
    let sig = "";
    let notice: SessionNotice | null = null;
    if (view.shelf === "archived" || view.shelf === "settled") {
      sig = "";
    } else if (childStatus) {
      const ended = view.recentFailedChildren?.find((c: ChildAgentView) => c?.status === (attn?.kind || eff));
      const live = view.children?.items?.find(
        (c: ChildAgentView) => c?.status === (attn?.kind || eff) && c?.termState !== "finished"
      );
      const child = ended || live;
      const childAddress = attn?.childAddress || child?.address || "";
      // The address here changes once the child's machine becomes known; that is no news.
      const childId = findChildInSession(view, childAddress)?.wireAddress || childAddress;
      const childSig = `child:${attn?.kind || eff}:${childId}`;
      const rememberedSeq = timerWakeSeq ?? (prevState.woke ? prevState.wokeSeq : prevState.snoozed ? 0 : null);
      sig = formatNoticeSig(childSig, rememberedSeq);
      if (known && prevState.baseSig !== childSig) {
        notice = {
          tabId,
          status: childStatus,
          subAgent: true,
          terminal: ended ? null : attn?.childAddress || live?.address || null,
        };
      }
    } else if (selfAttention) {
      const rememberedSeq = timerWakeSeq ?? (prevState.woke ? prevState.wokeSeq : prevState.snoozed ? 0 : null);
      sig = formatNoticeSig("", rememberedSeq);
    } else if (
      attn?.kind === "woke" ||
      (timerWakeSeq !== null && !view.isWorkingEffective && view.shelf !== "snoozed")
    ) {
      const wSeq = timerWakeSeq ?? prevState.wokeSeq;
      sig = formatNoticeSig("", wSeq);
      if (known && (!prevState.woke || (wSeq > 0 && prevState.wokeSeq !== wSeq))) {
        notice = { tabId, status: "woke", subAgent: false, terminal: null };
      }
    } else if (view.shelf === "snoozed") {
      sig = "snoozed";
    } else if (prevState.woke && timerWakeSeq !== null) {
      sig = formatNoticeSig("", timerWakeSeq);
    }
    next[tabId] = sig;
    if (notice) notices.push(notice);
  }
  return { next, notices };
}

function sameStringMap(a: Record<string, string> | null, b: Record<string, string>): boolean {
  if (!a) return false;
  const ak = Object.keys(a);
  if (ak.length !== Object.keys(b).length) return false;
  return ak.every((k) => a[k] === b[k]);
}

/**
 * Posts `diffSessionNotices` news as toasts, skipping the session the person is looking at, plus the
 * replacements for held host alerts. Returns when to call again if a held alert's deadline can pass
 * without any state change, or null.
 */
export function syncSessionNotices(): number | null {
  if (typeof checking === "function" && checking()) return null;
  const raw = rawDomainState();
  const prev = (shared("keep.sessionNoticeSeen") as Record<string, string> | null) || null;
  // Nothing synced yet: no baseline to take.
  if (!prev && Object.keys(raw.sessions).length === 0) return null;
  const { next, notices: changed } = diffSessionNotices(prev, raw.sessions);
  if (!sameStringMap(prev, next)) setShared("keep.sessionNoticeSeen", next);
  const { notices: held, recheckAt } = settleHeldDoneAlerts(raw.sessions, Date.now());
  const notices = [...(prev ? changed : []), ...held];
  if (notices.length === 0) return recheckAt;
  const f = focused();
  const looking = hostWindow()?.active !== false;
  for (const n of notices) {
    // A held alert replaces a host toast that already showed, so it posts even on the open tab.
    if (!held.includes(n) && looking && f?.tab === n.tabId && !getUi().projectHomeKey) continue;
    const view = raw.sessions?.[n.tabId];
    const childAddr =
      n.terminal ||
      (n.subAgent
        ? view?.recentFailedChildren?.find((c: ChildAgentView) => c?.status === view?.effectiveActivity)?.address ||
          null
        : null);
    // The daemon's child rollup says "pending_approval" for any blocked child; the host record knows the kind.
    // Until that record says blocked, leave "approve" so the toast keeps reading it.
    const term =
      n.subAgent && n.status === "approve" && n.terminal ? terminals().find((tm) => tm.address === n.terminal) : null;
    const refined = term ? hostAlertStatus("error", term) : null;
    const status = refined?.settled ? refined.status : n.status;
    const d = describeSessionToast({ tabId: n.tabId, terminal: childAddr, status, subAgent: n.subAgent });
    if (!d) continue;
    const hasChildIdentity = Boolean(n.subAgent && d.isSubAgent);
    const note = {
      title: d.parentTitle ? `${d.title} · ${d.parentTitle}` : d.title,
      body: `${d.phrase} · ${d.place}`,
      level: status === "fail" ? "error" : status === "done" ? "success" : "warning",
      action:
        n.terminal && !isUnresolvedChildKey(n.terminal)
          ? { name: "terminal.show", args: { terminal: n.terminal } }
          : { name: "tab.select", args: { id: n.tabId } },
      keep: {
        tabId: n.tabId,
        status,
        subAgent: n.subAgent,
        ...(hasChildIdentity && childAddr ? { terminal: childAddr } : {}),
        ...(hasChildIdentity && d.title ? { childName: d.title } : {}),
        ...(hasChildIdentity && d.agent?.id ? { childAgent: d.agent.id } : {}),
      },
    };
    // Host notifications carry extra fields through to the toast mod's props; `keep` tells keep-toast which session.
    notify(note as unknown as Parameters<typeof notify>[0]);
  }
  return recheckAt;
}

export function formatReasonCode(code: string | null | undefined): string {
  const s = String(code || "").trim();
  if (!s) return "";
  const map: Record<string, string> = {
    manual: "reason.manual",
    pr_dialog: "reason.prDialog",
    pr_merged: "reason.prMerged",
    auto_age: "reason.autoAge",
    herdr: "reason.herdr",
    not_installed: "reason.notInstalled",
    peer_not_installed: "reason.peerNotInstalled",
    peer_offline: "reason.peerOffline",
    target_offline: "reason.targetOffline",
    daemon_offline: "reason.daemonOffline",
    connect_failed: "reason.connectFailed",
    unauthorized: "reason.unauthorized",
    server_too_old: "reason.serverTooOld",
    client_too_old: "reason.clientTooOld",
    version_mismatch: "reason.versionMismatch",
    protocol_mismatch: "reason.protocolMismatch",
    ssh_failed: "reason.sshFailed",
    timeout: "reason.timeout",
    session_busy: "reason.threadBusy",
    thread_busy: "reason.threadBusy",
  };
  const key = map[s];
  if (key) {
    const tr = t(key);
    if (tr !== key) return tr;
  }
  return s.replace(/_/g, " ");
}

export function formatDaemonError(
  err: { code?: string; message?: string } | null | undefined,
  machine: string | null = null
): string {
  const code = typeof err?.code === "string" ? err.code : "";
  const host = machine || formatLocalMachineScope();
  if (code === "unauthorized") return t("banner.unauthorizedMsg");
  if (code === "session_busy" || code === "thread_busy") return t("error.threadBusy");
  if (code === "server_too_old" || code === "client_too_old") {
    return t("banner.versionMismatchMsg", {
      host: machine || t("common.thisComputer"),
      reason: err?.message || code,
    });
  }
  if (
    code === "peer_offline" ||
    code === "target_offline" ||
    code === "daemon_offline" ||
    code === "connect_failed" ||
    code === "disconnected"
  ) {
    return t("daemon.offlineOn", { host });
  }
  return err?.message || formatReasonCode(code) || t("daemon.offlineOn", { host });
}

export interface TabContext {
  tabId: string;
  session: SessionView | null;
  space: any | null;
  tab: any | null;
  machine: string | null;
  panes: any[];
}

export function resolveTabContext(
  tabId: string | null | undefined,
  { exactFirst = true, machine = null }: { exactFirst?: boolean; machine?: string | null } = {}
): TabContext {
  const st = getState();
  const allSpaces = spaces();
  const allPanes = panes();
  const sId = String(tabId || "").trim();
  if (!sId) return { tabId: "", session: null, space: null, tab: null, machine: machine || null, panes: [] };
  const norm = normalizeTabId(sId);

  let space: any | null = null;
  let tab: any | null = null;
  if (exactFirst) {
    for (const sp of allSpaces) {
      if (machine && ((sp as any).machine ?? null) !== machine) continue;
      const foundTab = (sp.tabs || []).find((tb) => tb.id === sId);
      if (foundTab) {
        space = sp;
        tab = foundTab;
        break;
      }
    }
  }
  if (!tab) {
    for (const sp of allSpaces) {
      if (machine && ((sp as any).machine ?? null) !== machine) continue;
      const foundTab = (sp.tabs || []).find((tb) => tb.id === sId || normalizeTabId(tb.id) === norm);
      if (foundTab) {
        space = sp;
        tab = foundTab;
        break;
      }
    }
  }
  const effMachine: string | null = space
    ? (space.machine ?? null)
    : machine || (sId.includes("/") ? sId.slice(0, sId.indexOf("/")) : null);
  let session = st.sessions?.[sId] || null;
  if (!session && effMachine) {
    session = st.sessions?.[remoteScopedTabKey(effMachine, norm)] || null;
  }
  if (!session && !effMachine) {
    session = st.sessions?.[norm] || null;
  }
  if (!session) {
    for (const [k, v] of Object.entries(st.sessions || {})) {
      if (normalizeTabId(k) !== norm) continue;
      const vm = v?.machine ?? v?.snapshot?.machine ?? (k.includes("/") ? k.slice(0, k.indexOf("/")) : null);
      if (effMachine ? vm !== effMachine : Boolean(vm)) continue;
      session = v;
      break;
    }
  }
  const tabKey = tab?.id || session?.id || sId;
  const termByAddr = new Map<string, any>();
  for (const tm of terminals()) {
    if (tm?.address) termByAddr.set(tm.address, tm);
  }
  const tabPanes = allPanes.filter(
    (p) =>
      p &&
      (p.tab === tabKey || p.tab === sId || normalizeTabId(p.tab) === norm) &&
      paneBelongsToMachine(p, effMachine, termByAddr)
  );
  return {
    tabId: tabKey,
    session,
    space,
    tab,
    machine: effMachine ?? session?.machine ?? session?.snapshot?.machine ?? null,
    panes: tabPanes,
  };
}

export interface BannerModel {
  visible: boolean;
  kind: string | null;
  daemonStatus: KeepClientStatusInfo;
  problemPeer: DaemonPeer | null;
  problemPeerAlertKey: string | null;
  sessionBanner: { kind: string; tabId: string; session: SessionView; isUnloaded?: boolean; until?: number } | null;
}

export function resolveBannerViewModel(
  stArg: KeepState | null = null,
  focusArg: Record<string, any> | null = null,
  spacesArg: any[] | null = null,
  panesArg: any[] | null = null
): BannerModel {
  const nextState = stArg || getState();
  const activeFocused = focusArg || focused();
  const allSpaces = spacesArg || spaces();
  const allPanes = Array.isArray(panesArg) ? panesArg : typeof panes === "function" ? panes() : [];
  const dStatus = getDaemonStatus();
  const dPeers = getDaemonPeers();
  const dismissed = new Set(Array.isArray(nextState.ui?.dismissedPeerAlerts) ? nextState.ui.dismissedPeerAlerts : []);

  const homeOpen = Boolean(nextState.ui?.projectHomeKey);
  const homeProj = homeOpen
    ? findUnifiedProjectByKey(nextState.ui?.projectHomeKey, nextState, allSpaces, getSettings())
    : null;
  const homeBinding =
    homeProj && nextState.ui?.projectHomeBindingKey
      ? homeProj.bindings.find((b) => b.bindingKey === nextState.ui?.projectHomeBindingKey) || homeProj.bindings[0]
      : homeProj?.bindings[0] || null;
  const ctx = activeFocused?.tab ? resolveTabContext(activeFocused.tab, { exactFirst: true }) : null;
  const curSession =
    ctx?.session || (activeFocused?.tab ? lookupSessionView(nextState.sessions, activeFocused.tab) : null);
  const activeSpace =
    ctx?.space ||
    (activeFocused?.tab ? allSpaces.find((sp) => sp.tabs?.some((tb: any) => tb.id === activeFocused.tab)) : null);
  const activeMachine: string | null = homeOpen
    ? (homeBinding?.machine ?? null)
    : (activeSpace?.machine ?? curSession?.machine ?? curSession?.snapshot?.machine ?? null);

  const isUnauthorized = dStatus.status === "error" && dStatus.errorCode === "unauthorized";
  const isIncompatible = dStatus.status === "incompatible";
  const activeFailCode = dStatus.errorCode || dStatus.lastFailure?.errorCode || null;
  const isDaemonDisconnected =
    !isUnauthorized &&
    !isIncompatible &&
    (dStatus.status === "disconnected" || (dStatus.status === "connecting" && Boolean(dStatus.lastFailure))) &&
    (activeFailCode === "daemon_offline" || activeFailCode === "connect_failed" || activeFailCode === "disconnected");

  const peerAlertKey = (p: DaemonPeer | null | undefined) =>
    `${p?.core_id || p?.name || "peer"}:${p?.state || ""}:${p?.error_code || ""}`;
  const problemPeer =
    dPeers.find((p) => {
      if (homeOpen && activeMachine && p?.name === activeMachine) {
        return false;
      }
      if (
        p?.protocol_mismatch ||
        p?.state === "not_installed" ||
        p?.error_code === "not_installed" ||
        p?.state === "needs_login" ||
        p?.error_code === "needs_login"
      ) {
        return !dismissed.has(peerAlertKey(p));
      }
      if (
        activeMachine &&
        p?.name === activeMachine &&
        (p?.state === "unreachable" || p?.state === "reconnecting" || p?.state === "offline")
      ) {
        return !dismissed.has(peerAlertKey(p));
      }
      return false;
    }) || null;

  const tabHasDormantPane = Boolean(activeFocused?.tab && paneTabHasDormant(allPanes, activeFocused.tab));
  const activeHandoffHere = activeFocused?.tab ? getActiveHandoffForTab(activeFocused.tab, nextState) : null;
  let sessionBanner: BannerModel["sessionBanner"] = null;
  if (!homeOpen && curSession && activeFocused?.tab) {
    const isWorkingEff = Boolean(curSession.isWorkingEffective);
    const hasTimerWake =
      curSession.wake != null &&
      curSession.wake.origin?.kind === "timer_expired" &&
      !isWorkingEff &&
      curSession.shelf !== "snoozed" &&
      curSession.shelf !== "settled" &&
      curSession.shelf !== "archived";
    if (hasTimerWake) {
      sessionBanner = {
        kind: "woke",
        tabId: activeFocused.tab,
        session: curSession,
        isUnloaded: curSession.residency === "unloaded",
      };
    } else if (activeHandoffHere && tabHasDormantPane) {
      sessionBanner = null;
    } else if (
      !tabHasDormantPane &&
      curSession.handoffBanner &&
      !curSession.handoffBanner.dismissed &&
      curSession.shelf !== "settled" &&
      curSession.shelf !== "archived"
    ) {
      sessionBanner = {
        kind: curSession.handoffBanner.tone === "info" ? "handoff_info" : "handoff_done",
        tabId: activeFocused.tab,
        session: curSession,
      };
    } else if (!tabHasDormantPane && curSession.shelf === "snoozed" && curSession.snoozedUntil) {
      sessionBanner = {
        kind: "snoozed",
        tabId: activeFocused.tab,
        session: curSession,
        until: curSession.snoozedUntil,
      };
    } else if (!tabHasDormantPane && curSession.shelf === "settled") {
      sessionBanner = { kind: "settled", tabId: activeFocused.tab, session: curSession };
    }
  }

  let kind: string | null = null;
  if (isUnauthorized) kind = "unauthorized";
  else if (isIncompatible) kind = "incompatible";
  else if (isDaemonDisconnected) kind = "disconnected";
  else if (problemPeer) kind = "peer_problem";
  else if (sessionBanner) kind = sessionBanner.kind;

  return {
    visible: Boolean(kind),
    kind,
    daemonStatus: dStatus,
    problemPeer,
    problemPeerAlertKey: problemPeer ? peerAlertKey(problemPeer) : null,
    sessionBanner,
  };
}

// =========================================================================
// Time & Snooze preset resolution (matches Herdr Keep exact labels & rules)
// =========================================================================

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

export function computeSnoozePresetTimestamp(
  preset: SnoozePreset | null | undefined,
  nowMs = Date.now()
): number | null {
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
    const wantDay =
      typeof preset.day === "number" ? preset.day : WEEKDAYS.indexOf(String(preset.day || "monday").toLowerCase());
    const dIdx = wantDay >= 0 ? wantDay : 1;
    let delta = (dIdx - base.getDay() + 7) % 7;
    if (delta === 0 && target.getTime() <= nowMs + 30000) delta = 7;
    target.setDate(target.getDate() + delta);
    return target.getTime();
  }
  return null;
}

export function formatTimeClock(ts: number, fmt = "relative"): string {
  const d = new Date(ts);
  const hh = d.getHours();
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (fmt === "24h") return `${String(hh).padStart(2, "0")}:${mm}`;
  const ampm = hh >= 12 ? t("time.pm") : t("time.am");
  const h12 = hh % 12 === 0 ? 12 : hh % 12;
  return t("time.clock12", { ampm, h: h12, mm });
}

export interface FormattedSnoozePresetItem {
  preset: SnoozePreset;
  until: number;
  label: string;
  sub: string;
  minuteKey: number;
}

/** When a snooze ends, as the presets show it: the time today, the weekday and time otherwise. */
export function formatSnoozeEnd(until: number, nowMs = Date.now(), fmt = "relative"): string {
  const target = new Date(until);
  const time = formatTimeClock(until, fmt);
  if (target.toDateString() === new Date(nowMs).toDateString()) return time;
  return t("snooze.subDayTime", { day: t(`snooze.short${target.getDay()}`), time });
}

export function formatSnoozePresetItem(
  preset: SnoozePreset,
  nowMs = Date.now(),
  fmt = "relative"
): FormattedSnoozePresetItem | null {
  const until = computeSnoozePresetTimestamp(preset, nowMs);
  if (!until) return null;
  const target = new Date(until);
  const now = new Date(nowMs);
  const dayStartNow = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dayStartTarget = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime();
  const dayDiff = Math.round((dayStartTarget - dayStartNow) / 86400000);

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

  return { preset, until, label, sub: formatSnoozeEnd(until, nowMs, fmt), minuteKey: Math.floor(until / 60000) };
}

export function buildSnoozePresetOptions(
  presets: SnoozePreset[] | null | undefined,
  nowMs = Date.now(),
  fmt = "relative"
): FormattedSnoozePresetItem[] {
  const list = Array.isArray(presets) ? presets : DEFAULT_SNOOZE_PRESETS;
  const items: FormattedSnoozePresetItem[] = [];
  const seen = new Set<number>();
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

export function formatRelativeAge(ts: number | null | undefined, fmt = "relative", nowMs = Date.now()): string {
  if (!ts) return "";
  if (fmt === "12h" || fmt === "24h" || fmt === "locale") {
    return formatTimeClock(ts, fmt === "locale" ? "12h" : fmt);
  }
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return t("time.underMin");
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return t("time.min", { n: mins });
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return t("time.hour", { n: hrs });
  const days = Math.floor(hrs / 24);
  if (days < 30) return t("time.day", { n: days });
  return t("time.month", { n: Math.floor(days / 30) });
}

/** When something happened, inside a sentence: "1m ago". A bare age in a list is `formatRelativeAge`. */
export function formatSinceAge(ts: number | null | undefined, fmt = "relative", nowMs = Date.now()): string {
  const age = formatRelativeAge(ts, fmt, nowMs);
  if (!age || fmt === "12h" || fmt === "24h" || fmt === "locale") return age;
  return age === t("time.underMin") ? t("common.justNow") : t("time.ago", { age });
}

/** How long a thread has waited in its state, for a badge that ticks once a minute: "" when the
 *  host gives no start time (herdr-app before 0.1.19). */
export function formatStatusAge(since: number | null | undefined, nowMs = Date.now()): string {
  return formatRelativeAge(since, "relative", nowMs);
}

// Herdr Core moves AgentInfo.since only when an agent's raw state changes, not when a blocked report
// switches kind (permission -> question -> plan). Remember which status each time dated, per terminal, before
// panes are ranked. Once a switch shows up under the same time, that time no longer dates any status (switching
// back included, or after another pane briefly wins) until Core reports a new one.
const _datedStatus = new Map<string, { status: string; since: number; switched: boolean }>();

export function datedStatusSince(
  id: string | null | undefined,
  status: string | null,
  since: number | null
): number | null {
  if (!id || !status || since == null) return since;
  const seen = _datedStatus.get(id);
  if (seen && seen.since === since) {
    if (seen.status !== status) seen.switched = true;
    return seen.switched ? null : since;
  }
  if (!seen && _datedStatus.size >= 512) _datedStatus.clear();
  _datedStatus.set(id, { status, since, switched: false });
  return since;
}

/** When the thread entered the state its badge shows: the run start while working, else the deciding
 *  agent's AgentInfo.since. Null when unknown (herdr-app before 0.1.19, sleeping or tab-only status). */
export function threadStateSince(item: ResolvedSession | null | undefined): number | null {
  if (!item?.badge) return null;
  if (item.badge.id === "working" || item.badge.id === "awaiting_children") return item.workingSince || null;
  // An unread mark can show Completed over an idle agent; that time dates the idle state, not a completion.
  if (item.badge.id === "completed" && item.ownActivity !== "completed") return null;
  return item.statusSince || null;
}

export function formatTimeLeft(ms: number): string {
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

/** When a snoozed thread comes back ("in 3h"), wherever the time stands alone: other bare times look back. */
export function formatWakeIn(ms: number): string {
  return t("time.in", { time: formatTimeLeft(ms) });
}

/** A live working duration at minute resolution ("<1m", "12m", "1h 5m"), so the view redraws once a minute. */
export function formatDurationCompact(ms: number): string {
  const m = Math.floor(Math.max(0, ms) / 60000);
  if (m < 1) return t("time.underMin");
  return m < 60 ? t("time.min", { n: m }) : t("time.hourMin", { h: Math.floor(m / 60), m: m % 60 });
}

// =========================================================================
// Exact Herdr Keep State Machine: Status priority & Shelf classification
// =========================================================================

const STATUS_RANK: Record<string, number> = {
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

export function readProgramMeta(raw: any): { key: string; name: string; shell: boolean; agent: boolean } {
  if (!raw) return { key: "", name: "", shell: false, agent: false };
  if (typeof raw === "object") {
    return {
      key: String(raw.key || "")
        .trim()
        .toLowerCase(),
      name: String(raw.name || "")
        .trim()
        .toLowerCase(),
      shell: Boolean(raw.shell),
      agent: Boolean(raw.agent),
    };
  }
  const s = String(raw || "")
    .trim()
    .toLowerCase();
  const base = s.split(/\s+/)[0]?.split(/[\\/]/).pop() || "";
  const isShell =
    s === "shell" ||
    base === "zsh" ||
    base === "bash" ||
    base === "sh" ||
    base === "fish" ||
    base === "dash" ||
    base === "nu" ||
    base === "pwsh" ||
    base === "powershell.exe" ||
    base === "cmd.exe";
  return { key: s, name: base || s, shell: isShell, agent: Boolean(detectAgentKind(s)) };
}

/** AgentInfo.since (herdr-app 0.1.19+): epoch ms of the agent's last reported state change.
 *  Null on older hosts, which omit the field, and when the core omits the initial time. */
export function agentStateSince(agent: unknown): number | null {
  if (!agent || typeof agent !== "object" || !("since" in agent)) return null;
  const v = agent.since;
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
}

/** The tab's most urgent status, the agent kind to show, and `since`: when the deciding pane's agent
 *  entered that status (the earliest among panes tied on it), or null when the host doesn't say. */
export function pickHighestStatus(
  panesOfTab: any[],
  termMap: Map<string, any>,
  agentMap: Map<string, any> | null = null,
  tab: any = null
): { status: string | null; agentKind: string | null; maxTurn: number; since: number | null } {
  let best: string | null = null;
  let bestSince: number | null = null;
  let bestRank = 0;
  let bestAgent: string | null = null;
  let bestAgentPriority = -1;
  let maxTurn = 0;
  // The most urgent pane that needs the person and says why (approval, question, plan, error).
  let needsYou: string | null = null;
  let needsYouRank = 0;
  let needsYouSince: number | null = null;
  for (const p of panesOfTab || []) {
    const term = p.terminal ? termMap?.get(p.terminal) : null;
    const agent = p.terminal && agentMap ? agentMap.get(p.terminal) : null;
    if (term?.turn && term.turn > maxTurn) maxTurn = term.turn;
    const rawTermSt = typeof term?.status === "object" && term?.status !== null ? term.status.state : term?.status;
    // The host rolls an errored agent up to "blocked" in agents() and tab status; the record keeps "error".
    const st = rawTermSt === "error" ? "error" : (agent?.status ?? p?.status ?? rawTermSt ?? null);
    const statusKindRaw = terminalStatusKind(term, agent);
    const state = term?.state || "live";
    let norm: string | null = null;
    if (
      (state === "finished" || (term?.exit_code != null && term.exit_code > 0) || term?.reason === "failed") &&
      term?.exit_code &&
      term.exit_code !== 0 &&
      term?.reason !== "killed"
    ) {
      norm = "failed";
    } else if (st === "error") {
      norm = "failed";
    } else if (st === "blocked") {
      norm =
        statusKindRaw === "question" ? "awaiting_input" : statusKindRaw === "plan" ? "plan_ready" : "pending_approval";
    } else if (st === "working") {
      norm = "working";
    } else if (st === "done") {
      norm = "completed";
    } else if (st === "idle") {
      norm = "idle";
    }
    const r = norm ? STATUS_RANK[norm] || 0 : 0;
    // An exit code says the process ended; the agent's last report time is not when that happened.
    const paneSince =
      norm === "failed" && st !== "error" ? null : datedStatusSince(p.terminal, norm, agentStateSince(agent));
    if (r > bestRank) {
      bestRank = r;
      best = norm;
      bestSince = paneSince;
    } else if (r > 0 && norm === best && paneSince != null && (bestSince == null || paneSince < bestSince)) {
      bestSince = paneSince;
    }
    if (norm && NEEDS_YOU_STATUSES.has(norm) && r > needsYouRank) {
      needsYouRank = r;
      needsYou = norm;
      needsYouSince = paneSince;
    } else if (norm && norm === needsYou && paneSince != null && (needsYouSince == null || paneSince < needsYouSince)) {
      needsYouSince = paneSince;
    }
    const pProg = readProgramMeta(p?.program);
    const tProg = readProgramMeta(term?.program);
    const paneHasLiveAgentStatus = Boolean(agent) || (Boolean(st) && st !== "idle" && state !== "finished");
    let detected: string | null = null;
    if (!paneHasLiveAgentStatus && (pProg.shell || tProg.shell) && !pProg.agent && !tProg.agent) {
      detected = "shell";
    } else {
      detected =
        detectAgentKind(pProg.agent ? pProg.name || pProg.key : "") ||
        detectAgentKind(tProg.agent ? tProg.name || tProg.key : "") ||
        detectAgentKind(agent?.app) ||
        detectAgentKind(agent?.program?.key) ||
        detectAgentKind(term?.labels?.["keep.agent"]) ||
        detectAgentKind(pProg.name || pProg.key) ||
        detectAgentKind(tProg.name || tProg.key) ||
        detectAgentKind(p.app) ||
        detectAgentKind(term?.agent) ||
        (pProg.shell || tProg.shell ? "shell" : null);
    }
    if (detected) {
      const isShell = detected === "shell";
      const activeBoost = p?.active ? 10 : 0;
      const priority = (isShell ? r : 100 + r) + activeBoost;
      if (priority > bestAgentPriority) {
        bestAgentPriority = priority;
        bestAgent = detected;
      }
    }
  }
  if (tab?.status) {
    const tabNorm = tab.status === "blocked" ? "pending_approval" : tab.status === "done" ? "completed" : tab.status;
    const tr = STATUS_RANK[tabNorm] || 0;
    if (tabNorm === "pending_approval" && needsYou) {
      // The tab's "blocked" covers approval, questions, plans and errors alike; the pane says which,
      // even when a sibling pane is still working.
      bestRank = needsYouRank;
      best = needsYou;
      bestSince = needsYouSince;
    } else if (tr > bestRank) {
      // Only the tab says so: no pane's agent reports when it started.
      bestRank = tr;
      best = tabNorm;
      bestSince = null;
    }
  }
  return { status: best, agentKind: bestAgent, maxTurn, since: bestSince };
}

const NEEDS_YOU_STATUSES = new Set(["pending_approval", "awaiting_input", "plan_ready", "failed"]);

// =========================================================================
// Multi-Machine Helpers & Remote Path / Directory Discovery
// =========================================================================

export function locKey(machine: string | null | undefined, path: string | null | undefined): string {
  return `${machine || "local"}::${path || ""}`;
}

export function prCacheKey(
  machine: string | null | undefined,
  root: string | null | undefined,
  branch: string | null | undefined
): string {
  return `${machine || "local"}::${root || ""}:${branch || ""}`;
}

/** One PR of a branch a thread pushed, or a push still waiting for one (sent on the thread record). */
/** Open PRs first, then pushes still waiting for a PR, then finished ones. */
function trackedPrRank(pr: TrackedPr): number {
  if (!pr.number) return 2;
  if (pr.state === "OPEN") return pr.isDraft ? 1 : 0;
  return pr.state === "MERGED" ? 3 : 4;
}

export function sortTrackedPrs(list: TrackedPr[] | null | undefined): TrackedPr[] {
  if (!list || list.length === 0) return [];
  if (list.length === 1) return [list[0]];
  let inOrder = true;
  let prevRank = trackedPrRank(list[0]);
  for (let i = 1; i < list.length; i++) {
    const r = trackedPrRank(list[i]);
    if (r < prevRank) {
      inOrder = false;
      break;
    }
    prevRank = r;
  }
  return inOrder ? [...list] : [...list].sort((a, b) => trackedPrRank(a) - trackedPrRank(b));
}

/** The PRs that caused the thread's latest settle first, then the rest in the usual order. */
export function settledByPrs(list: TrackedPr[] | null | undefined): TrackedPr[] {
  const sorted = sortTrackedPrs(list);
  const last = Math.max(0, ...sorted.map((p) => p.causedSettleAt || 0));
  if (!last) return sorted;
  return [...sorted.filter((p) => p.causedSettleAt === last), ...sorted.filter((p) => p.causedSettleAt !== last)];
}

/** Icon, color, pill tone and words for one PR, or for a push that has no PR yet. */
export function prVisual(
  c: ThemePalette,
  pr: Partial<TrackedPr>
): { icon: string; color: Color; tone: string; label: string; state: string } {
  if (!pr?.number) {
    return { icon: "arrow-up", color: c.muted, tone: "neutral", label: t("pr.pushed"), state: t("pr.stateNoPr") };
  }
  const label = `#${pr.number}`;
  if (pr.state === "MERGED")
    return { icon: "git-merge", color: c.violet, tone: "violet", label, state: t("pr.stateMerged") };
  if (pr.state === "CLOSED") {
    return { icon: "git-pull-request-closed", color: c.error, tone: "error", label, state: t("pr.stateClosed") };
  }
  if (pr.isDraft) {
    return { icon: "git-pull-request-draft", color: c.dim, tone: "neutral", label, state: t("pr.stateDraft") };
  }
  return { icon: "git-pull-request", color: c.done, tone: "done", label, state: t("pr.stateOpen") };
}

/** `github.com/owner/repo` → `repo`. */
export function prRepoName(pr: Partial<TrackedPr>): string {
  return (
    String(pr?.repo || "")
      .split("/")
      .pop() || ""
  );
}

/** One line per PR: `web-app #123 · Open`, or `web-app fix/x · Pushed, no PR yet`. */
export function trackedPrTooltip(c: ThemePalette, list: TrackedPr[]): string {
  return sortTrackedPrs(list)
    .map((pr) => `${prRepoName(pr)} ${pr.number ? `#${pr.number}` : pr.branch} · ${prVisual(c, pr).state}`)
    .join("\n");
}

export function spaceMachine(spaceOrTabId: any): string | null {
  if (!spaceOrTabId) return null;
  if (typeof spaceOrTabId === "object") return spaceOrTabId.machine ?? null;
  const sp = spaces().find((x) => x.id === spaceOrTabId || (x.tabs || []).some((t) => t.id === spaceOrTabId)) as any;
  return sp?.machine ?? null;
}

export async function refreshMachinesList(): Promise<any[]> {
  await refreshDaemonPeers().catch(() => []);
  try {
    const r = await hc(["machine", "ls", "--json"]);
    if (r?.code === 0 && r.stdout.trim()) {
      const parsed = JSON.parse(r.stdout.trim());
      const list = (parsed.machines || []).filter((m: any) => !m.temporary);
      mutateState((d) => {
        d.machines = list;
      });
      return list;
    }
  } catch {}
  return getState().machines || [];
}

export interface MachineOption {
  name: string | null;
  label: string;
  state: string | null;
  target: string;
  version?: string | null;
  via?: boolean;
  keeps_running_after_logout?: boolean;
  why?: string | null;
  layout?: string;
  daemonState?: string | null;
  daemonVersion?: string | null;
  protocolVersion?: number | null;
  protocolMismatch?: boolean;
  daemonErrorCode?: string | null;
  daemonErrorMessage?: string | null;
}

export function getMachineOptions(): MachineOption[] {
  const st = getState();
  const hcList = Array.isArray(st.machines) ? st.machines : [];
  const docMachines = typeof machines === "function" ? machines() : [];
  const spMachines = spaces()
    .map((s: any) => s.machine)
    .filter(Boolean);
  const peersByName = new Map(
    getDaemonPeers()
      .filter((p) => p?.name)
      .map((p) => [p.name, p])
  );

  const byName = new Map<string, MachineOption>();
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
  for (const dm of docMachines as any[]) {
    if (!dm?.name) continue;
    const prev: MachineOption = byName.get(dm.name) || { name: dm.name, label: dm.name, state: null, target: "" };
    byName.set(dm.name, {
      ...prev,
      layout: dm.layout || prev.layout,
      state:
        dm.layout === "ready"
          ? "connected"
          : prev.state || (dm.layout === "unavailable" ? "unreachable" : "connecting"),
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
    ...Array.from(byName.values()).sort((a, b) => (a.name || "").localeCompare(b.name || "")),
  ];
}

export function isWindowsDrivePath(p: string | null | undefined): boolean {
  return /^[a-zA-Z]:([\\/]|$)/.test(String(p || "").trim());
}

export function isWindowsDriveRoot(p: string | null | undefined): boolean {
  return /^[a-zA-Z]:[\\/]?$/.test(String(p || "").trim());
}

export function parentDir(p: string | null | undefined): string {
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

function warmConnectedPeerHomes(cx: KeepCx | Record<string, any> | null = null): void {
  if ((typeof checking === "function" && checking()) || !_daemonSyncOwner || !_daemonClient) return;
  const client = _daemonClient;
  if (!client.isConnected()) return;
  for (const peer of getDaemonPeers()) {
    if (!peer?.name || peer.state !== "connected" || peer.protocol_mismatch) continue;
    const mk = normalizeMachineKey(peer.name);
    if (mk === "local" || getCachedMachineHome(mk) || _daemonHomePending.has(mk)) continue;
    const pending = (async () => {
      try {
        const res = (await client.fsStat("~", resolveDaemonTarget(peer.name))) as Record<string, any> | null;
        if (!_daemonSyncOwner || _daemonClient !== client) return "~";
        const h = normalizeResolvedHome(res?.home || res?.expanded || "");
        if (h) {
          cacheMachineHome(mk, h);
          sweepUiFlightHints();
          syncHostChrome();
          cx?.notify?.();
          return h;
        }
      } catch {}
      return "~";
    })();
    _daemonHomePending.set(mk, pending);
    pending.finally(() => {
      if (_daemonHomePending.get(mk) === pending) {
        _daemonHomePending.delete(mk);
      }
    });
  }
}

export async function resolveMachineHome(on: string | null = null): Promise<string> {
  if (!on) return home();
  const mk = normalizeMachineKey(on);
  if (mk === "local") return home();
  if (_daemonHomeCache.has(mk)) return _daemonHomeCache.get(mk)!;
  if (_daemonHomePending.has(mk)) return _daemonHomePending.get(mk)!;
  const pending = (async () => {
    try {
      const res = (await sendDaemonRpc((c) => c.fsStat("~", resolveDaemonTarget(on)))) as Record<string, any> | null;
      const h = normalizeResolvedHome(res?.home || res?.expanded || "");
      if (h) {
        cacheMachineHome(mk, h);
        return h;
      }
    } catch {}
    return "~";
  })();
  _daemonHomePending.set(mk, pending);
  try {
    return await pending;
  } finally {
    if (_daemonHomePending.get(mk) === pending) {
      _daemonHomePending.delete(mk);
    }
  }
}

export async function expandMachinePath(rawPath: string | null | undefined, on: string | null = null): Promise<string> {
  const s = String(rawPath || "")
    .trim()
    .replace(/\\/g, "/");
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

export function resolveConfiguredBaseDir(
  settingVal: string | null | undefined,
  fallbackRel: string,
  machine: string | null = null,
  machineHome: string | null = null,
  allowRemoteAbs = false
): string {
  const baseHome = normalizeFolderPath(machineHome || (machine ? "~" : home() || "/"));
  const homeJoin = (rel: string) => `${baseHome === "/" ? "" : baseHome}/${rel}`;
  const raw = normalizeFolderPath(settingVal || "");
  if (raw) {
    if (raw === "~") return baseHome;
    if (raw.startsWith("~/")) return homeJoin(raw.slice(2));
    // Local absolute paths (e.g. macOS external SSD) apply to remote hosts only when explicitly overridden for that host
    if (!machine || allowRemoteAbs) return raw;
  }
  return homeJoin(fallbackRel);
}

export function resolveWorktreeBaseDir(
  machine: string | null = null,
  machineHome: string | null = null,
  settings: KeepSettings | null = null
): string {
  const s = settings || getSettings();
  const ms = getMachineSettings(machine, settings);
  return resolveConfiguredBaseDir(
    ms?.worktreeBaseDir,
    ".keep-worktrees",
    machine,
    machineHome,
    hasMachineOverride(machine, "worktreeBaseDir", s)
  );
}

export function resolveScratchBaseDir(
  machine: string | null = null,
  machineHome: string | null = null,
  settings: KeepSettings | null = null
): string {
  const s = settings || getSettings();
  const ms = getMachineSettings(machine, settings);
  return resolveConfiguredBaseDir(
    ms?.scratchBaseDir,
    ".herdr/scratch",
    machine,
    machineHome,
    hasMachineOverride(machine, "scratchBaseDir", s)
  );
}

const SYSTEM_PARENT_DIRS = new Set([
  "/",
  "/Users",
  "/home",
  "/etc",
  "/tmp",
  "/private/tmp",
  "/var",
  "/private/var",
  "/Volumes",
]);

export async function resolveProjectsBaseDir(
  machine: string | null = null,
  machineHome: string | null = null,
  settings: KeepSettings | null = null
): Promise<string> {
  const s = settings || getSettings();
  const ms = getMachineSettings(machine, settings);
  const baseHome = normalizeFolderPath(
    machineHome ?? (await resolveMachineHome(machine)) ?? (machine ? "~" : home() || "/")
  );
  const rawCfg = normalizeFolderPath(ms?.projectsBaseDir || "");
  if (rawCfg) {
    if (rawCfg === "~") return baseHome;
    if (rawCfg.startsWith("~/")) return `${baseHome === "/" ? "" : baseHome}/${rawCfg.slice(2)}`;
    if (!machine || hasMachineOverride(machine, "projectsBaseDir", s)) return rawCfg;
  }
  const counts = new Map<string, number>();
  const st = getState();
  for (const p of getAllProjects(st, spaces(), settings)) {
    if (p.isScratch || (p.machine ?? null) !== (machine ?? null) || !p.folder) continue;
    if (isHomeFolder(p.folder, baseHome) || isManagedWorktreePath(p.folder, ms, machine, baseHome)) continue;
    const par = parentDir(p.folder);
    if (!par || par === baseHome || SYSTEM_PARENT_DIRS.has(par)) continue;
    counts.set(par, (counts.get(par) || 0) + 1);
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [dir, cnt] of counts.entries()) {
    if (cnt > bestCount) {
      best = dir;
      bestCount = cnt;
    }
  }
  return best || `${baseHome === "/" ? "" : baseHome}/workspace`;
}

const NON_CLONE_WEB_ROUTE_RE =
  /^(?:issues|pull|pulls|blob|tree|commit|commits|releases|actions|wiki|settings|merge_requests|src|compare)$/i;

export function parseGitCloneUrl(raw: string | null | undefined): { url: string; repoName: string } | null {
  const s = String(raw || "").trim();
  if (!s || s.startsWith("-") || /\s/.test(s)) return null;
  let pathPart: string | null = null;
  let isHttp = false;
  const protoMatch = /^(?:(https?)|(ssh|git)):\/\/([^/]+)\/(.+)$/i.exec(s);
  if (protoMatch) {
    const authority = protoMatch[3];
    const hostPort = authority.includes("@") ? authority.slice(authority.lastIndexOf("@") + 1) : authority;
    const host = hostPort.startsWith("[") ? hostPort : hostPort.split(":")[0];
    if (!host || host.startsWith("-") || /[=\\]/.test(host)) return null;
    isHttp = Boolean(protoMatch[1]);
    pathPart = protoMatch[4];
  } else {
    const fileMatch = /^file:\/\/\/(.+)$/i.exec(s);
    if (fileMatch) {
      pathPart = fileMatch[1];
    } else {
      const scpMatch = /^(?:[a-zA-Z0-9._-]+@)?([a-zA-Z0-9][a-zA-Z0-9.-]*):([^/].*)$/.exec(s);
      if (scpMatch && !/^[a-zA-Z]:/.test(s) && scpMatch[2].includes("/")) {
        pathPart = scpMatch[2];
      }
    }
  }
  if (!pathPart) return null;
  const cleaned = pathPart.split(/[?#]/)[0].replace(/\/+$/, "");
  const segments = cleaned.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  if (isHttp && segments.some((segment) => NON_CLONE_WEB_ROUTE_RE.test(segment))) {
    return null;
  }
  const seg = segments.pop() || "";
  const repoName = seg.replace(/\.git$/i, "").replace(/[^a-zA-Z0-9._-]/g, "-");
  if (!repoName || repoName === "." || repoName === "..") return null;
  return { url: s, repoName };
}

export function normalizeRepoRemoteIdentity(rawUrl: string | null | undefined): string | null {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return null;
  for (let i = 0; i < trimmed.length; i++) {
    const cc = trimmed.charCodeAt(i);
    if (cc < 0x20 || cc === 0x7f || /\s/.test(trimmed[i])) return null;
  }
  let hostPart = "";
  let pathPart = "";
  const schemeIdx = trimmed.indexOf("://");
  if (schemeIdx >= 0) {
    const scheme = trimmed.slice(0, schemeIdx).toLowerCase();
    const afterScheme = trimmed.slice(schemeIdx + 3);
    const slashIdx = afterScheme.indexOf("/");
    if (slashIdx <= 0) return null;
    const authority = afterScheme.slice(0, slashIdx);
    pathPart = afterScheme.slice(slashIdx + 1);
    const atIdx = authority.lastIndexOf("@");
    const withoutAuth = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
    let cleanHost = withoutAuth;
    if ((scheme === "ssh" || scheme === "git+ssh") && cleanHost.toLowerCase() === "ssh.github.com:443") {
      cleanHost = "github.com";
    } else if (
      ((scheme === "ssh" || scheme === "git+ssh") && cleanHost.endsWith(":22")) ||
      (scheme === "https" && cleanHost.endsWith(":443")) ||
      (scheme === "http" && cleanHost.endsWith(":80")) ||
      (scheme === "git" && cleanHost.endsWith(":9418"))
    ) {
      cleanHost = cleanHost.slice(0, cleanHost.lastIndexOf(":"));
    }
    hostPart = cleanHost;
  } else if (!trimmed.startsWith("/") && !trimmed.startsWith(".")) {
    const atIdx = trimmed.indexOf("@");
    const withoutAuth = atIdx >= 0 ? trimmed.slice(atIdx + 1) : trimmed;
    const colonIdx = withoutAuth.indexOf(":");
    if (colonIdx <= 0) return null;
    hostPart = withoutAuth.slice(0, colonIdx);
    pathPart = withoutAuth.slice(colonIdx + 1);
  } else {
    return null;
  }

  const host = hostPart.trim().toLowerCase();
  const pathNoQ = pathPart.split(/[?#]/)[0];
  let cleanPath = pathNoQ.trim().replace(/^\/+|\/+$/g, "");
  if (cleanPath.toLowerCase().endsWith(".git")) {
    cleanPath = cleanPath.slice(0, -4).replace(/\/+$/g, "");
  }
  if (!host || !cleanPath || !cleanPath.includes("/")) return null;
  const segs = cleanPath.split("/");
  if (segs.some((seg) => !seg || seg === "." || seg === "..")) return null;

  const lastColon = host.lastIndexOf(":");
  const hostname = lastColon >= 0 ? host.slice(0, lastColon) : host;
  const caseInsensitive =
    hostname === "github.com" ||
    hostname.includes("gitlab") ||
    hostname === "bitbucket.org" ||
    hostname === "dev.azure.com";
  return `${host}/${caseInsensitive ? cleanPath.toLowerCase() : cleanPath}`;
}

export async function cloneGitRepository({
  url,
  destFolder,
  machine = null,
  shouldDispatch = null,
}: {
  url: string;
  destFolder: string;
  machine?: string | null;
  shouldDispatch?: (() => boolean) | null;
}): Promise<{ ok: boolean; folder?: string; error?: string; aborted?: boolean }> {
  if (typeof checking === "function" && checking()) {
    return { ok: false, error: t("newProject.cloneFailed") };
  }
  if (shouldDispatch && !shouldDispatch()) return { ok: false, aborted: true };
  const expanded = await expandMachinePath(destFolder, machine);
  if (shouldDispatch && !shouldDispatch()) return { ok: false, aborted: true };
  if (!expanded) return { ok: false, error: t("newProject.cloneFailed") };
  const sendGuard = shouldDispatch ? () => Boolean(shouldDispatch()) : undefined;
  try {
    const res = (await sendDaemonRpc(
      (c) => c.fsClone(url, expanded, resolveDaemonTarget(machine), sendGuard ? { shouldSend: sendGuard } : {}),
      sendGuard ? { shouldSend: sendGuard } : {}
    )) as Record<string, any> | null;
    if (res?.ok) return { ok: true, folder: res.folder || expanded };
    return { ok: false, error: res?.error || t("newProject.cloneFailed") };
  } catch (e: any) {
    if (e?.code === "aborted" && rpcNotWritten(e)) {
      return { ok: false, aborted: true };
    }
    return { ok: false, error: formatDaemonError(e, machine) };
  }
}

export async function statMachinePath(rawPath: string, on: string | null = null): Promise<Record<string, any>> {
  const target = String(rawPath || "").trim() || "~";
  if (typeof checking === "function" && checking()) {
    return { path: target, expanded: target, canonical: target, exists: false, isDir: false, home: "" };
  }
  try {
    const res = await sendDaemonRpc((c) => c.fsStat(target, resolveDaemonTarget(on)));
    if (res && typeof res === "object") return res as Record<string, any>;
  } catch {}
  return { path: target, expanded: target, canonical: target, exists: false, isDir: false, home: "" };
}

export async function discoverMachineRepos(
  machine: string | null = null,
  { limit = 40, onError = null }: { limit?: number; onError?: ((msg: string) => void) | null } = {}
): Promise<any[]> {
  if (typeof checking === "function" && checking()) return [];
  const s = getSettings();
  const st = getState();
  const machineHome = await resolveMachineHome(machine);
  const baseHome = normalizeFolderPath(machineHome || (machine ? "~" : home() || "/"));
  const projects = getAllProjects(st, spaces());
  const ms = getMachineSettings(machine);

  const specMap = new Map<string, number>();
  const addSpec = (rawPath: string, depth: number) => {
    const p = normalizeFolderPath(rawPath);
    if (!p) return;
    if (isManagedWorktreePath(p, ms, machine, baseHome) || isScratchFolder(p, ms, machine, baseHome)) return;
    const prev = specMap.get(p) || 0;
    if (depth > prev) specMap.set(p, depth);
  };

  const cfgProjectsBase = normalizeFolderPath(ms?.projectsBaseDir || "");
  if (
    cfgProjectsBase &&
    (!machine || cfgProjectsBase.startsWith("~") || hasMachineOverride(machine, "projectsBaseDir", s))
  ) {
    const expandedCfg =
      cfgProjectsBase === "~"
        ? baseHome
        : cfgProjectsBase.startsWith("~/")
          ? `${baseHome === "/" ? "" : baseHome}/${cfgProjectsBase.slice(2)}`
          : cfgProjectsBase;
    addSpec(expandedCfg, 2);
  }

  for (const p of projects) {
    if (p.isScratch || (p.machine ?? null) !== (machine ?? null) || !p.folder) continue;
    if (isHomeFolder(p.folder, baseHome) || isManagedWorktreePath(p.folder, ms, machine, baseHome)) continue;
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
  let rawRepos: any[] = [];
  let rpcErr: string | null = null;
  let warnings: string[] = [];
  try {
    const res = (await sendDaemonRpc((c) =>
      c.fsRepos({ limit, rootSpecs, target: resolveDaemonTarget(machine) })
    )) as Record<string, any> | null;
    if (Array.isArray(res?.repos)) rawRepos = res.repos;
    if (Array.isArray(res?.warnings)) warnings = res.warnings.filter(Boolean);
  } catch (e: any) {
    rpcErr = formatDaemonError(e, machine);
  }

  const excluded = new Set<string>();
  for (const p of projects) {
    if (p.isScratch || (p.machine ?? null) !== (machine ?? null)) continue;
    if (p.folder) excluded.add(canonicalComparePath(p.folder, machine));
    if (p.root) excluded.add(canonicalComparePath(p.root, machine));
    if (p.commonDir?.endsWith("/.git")) excluded.add(canonicalComparePath(p.commonDir.slice(0, -5), machine));
  }

  const dedup = new Map<string, any>();
  const homePrefix = baseHome === "/" || baseHome === "~" ? "" : `${baseHome}/`;
  for (const r of rawRepos) {
    const canon = canonicalComparePath(r.path, machine);
    if (
      !canon ||
      excluded.has(canon) ||
      isManagedWorktreePath(canon, ms, machine) ||
      isScratchFolder(canon, ms, machine)
    )
      continue;
    if (dedup.has(canon)) continue;
    const displayPath =
      homePrefix && canon.startsWith(homePrefix) ? `~/${canon.slice(homePrefix.length)}` : r.displayPath || canon;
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

export interface MachineDirsResult {
  cwd: string;
  isGit: boolean;
  dirs: Array<{ name: string; path: string; isGit?: boolean; [key: string]: any }>;
  total: number;
  hasMore: boolean;
  truncated: boolean;
  partial: boolean;
  error: string | null;
  prefetched?: Record<string, MachineDirsResult> | null;
}

function normalizeMachineDirsResult(
  res: Record<string, any>,
  fallbackCwd: string,
  includePrefetched = false
): MachineDirsResult {
  let prefetched: Record<string, MachineDirsResult> | null = null;
  if (includePrefetched && res.prefetched && typeof res.prefetched === "object" && !Array.isArray(res.prefetched)) {
    const out: Record<string, MachineDirsResult> = {};
    for (const [k, v] of Object.entries(res.prefetched as Record<string, any>)) {
      if (v && typeof v === "object") {
        out[k] = normalizeMachineDirsResult(v, k, false);
      }
    }
    if (Object.keys(out).length > 0) prefetched = out;
  }
  return {
    cwd: res.cwd || fallbackCwd,
    isGit: Boolean(res.isGit),
    dirs: Array.isArray(res.dirs) ? res.dirs : [],
    total: Number(res.total) || 0,
    hasMore: Boolean(res.hasMore),
    truncated: Boolean(res.truncated || res.hasMore),
    partial: Boolean(res.partial),
    error: res.error || null,
    prefetched,
  };
}

export async function listMachineDirectories(
  dirPath: string | null | undefined,
  on: string | null = null,
  showHidden = false,
  opts: { offset?: number; limit?: number; query?: string; prefetchChildren?: boolean; fallbackToHome?: boolean } = {}
): Promise<MachineDirsResult> {
  const target = dirPath && String(dirPath).trim() ? String(dirPath).trim() : "~";
  const offset = Math.max(0, Number(opts?.offset) || 0);
  const limit = Math.max(1, Math.min(1000, Number(opts?.limit) || 100));
  const query = String(opts?.query || "").trim();
  const prefetchChildren = Boolean(opts?.prefetchChildren);
  const fallbackToHome = Boolean(opts?.fallbackToHome);
  if (typeof checking === "function" && checking()) {
    return {
      cwd: target,
      isGit: false,
      dirs: [],
      total: 0,
      hasMore: false,
      truncated: false,
      partial: false,
      error: null,
      prefetched: null,
    };
  }
  try {
    const res = (await sendDaemonRpc((c) =>
      c.fsDirs({
        path: target,
        showHidden,
        offset,
        limit,
        query,
        prefetchChildren,
        fallbackToHome,
        target: resolveDaemonTarget(on),
      })
    )) as Record<string, any> | null;
    if (res && typeof res === "object") {
      return normalizeMachineDirsResult(res, target, true);
    }
  } catch (e: any) {
    return {
      cwd: target,
      isGit: false,
      dirs: [],
      total: 0,
      hasMore: false,
      truncated: false,
      partial: false,
      error: formatDaemonError(e, on),
      prefetched: null,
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
    error: t("daemon.offlineOn", { host: on || formatLocalMachineScope() }),
    prefetched: null,
  };
}

export interface MachineFilesResult {
  cwd: string;
  entries: any[];
  total: number;
  hasMore: boolean;
  partial: boolean;
  error: string | null;
}

export async function listMachineFiles(
  dirPath: string | null | undefined,
  on: string | null = null,
  opts: { offset?: number; limit?: number; query?: string; exactPath?: boolean } = {}
): Promise<MachineFilesResult> {
  const raw = dirPath == null ? "" : String(dirPath);
  const trimmed = raw.trim();
  const target = trimmed ? (opts?.exactPath ? raw : trimmed) : "~";
  const wireTarget = target !== target.trimEnd() ? `${target}${target.endsWith("/") ? "" : "/"}.` : target;
  const offset = Math.max(0, Number(opts?.offset) || 0);
  const limit = Math.max(1, Math.min(2000, Number(opts?.limit) || 120));
  const query = String(opts?.query || "").trim();
  if (typeof checking === "function" && checking()) {
    return { cwd: target, entries: [], total: 0, hasMore: false, partial: false, error: null };
  }
  try {
    const res = (await sendDaemonRpc((c) =>
      c.fsFiles({ path: wireTarget, offset, limit, query, target: resolveDaemonTarget(on) })
    )) as Record<string, any> | null;
    if (res && typeof res === "object") {
      const rawCwd = typeof res.cwd === "string" && res.cwd ? res.cwd : target;
      const cwd = rawCwd === "/." ? "/" : rawCwd.length > 2 && rawCwd.endsWith("/.") ? rawCwd.slice(0, -2) : rawCwd;
      return {
        cwd,
        entries: Array.isArray(res.entries) ? res.entries : [],
        total: Number(res.total) || 0,
        hasMore: Boolean(res.hasMore),
        partial: Boolean(res.partial),
        error: res.error || null,
      };
    }
  } catch (e: any) {
    return {
      cwd: target,
      entries: [],
      total: 0,
      hasMore: false,
      partial: false,
      error: formatDaemonError(e, on),
    };
  }
  return {
    cwd: target,
    entries: [],
    total: 0,
    hasMore: false,
    partial: false,
    error: t("daemon.offlineOn", { host: on || formatLocalMachineScope() }),
  };
}

export async function fetchGitDiff(
  cwd: string | null | undefined,
  on: string | null = null
): Promise<{
  cwd: string;
  repoRoot: string | null;
  repoPrefix?: string;
  statusLines: any[];
  diffLines: any[];
  truncated: boolean;
  error: string | null;
}> {
  const target = String(cwd || "").trim();
  if (!target || (typeof checking === "function" && checking())) {
    return { cwd: target, repoRoot: null, statusLines: [], diffLines: [], truncated: false, error: null };
  }
  try {
    const res = (await sendDaemonRpc((c) => c.fsDiff(target, resolveDaemonTarget(on)))) as Record<string, any> | null;
    if (res && typeof res === "object") {
      return {
        cwd: res.cwd || target,
        repoRoot: res.repoRoot || null,
        repoPrefix: typeof res.repoPrefix === "string" ? res.repoPrefix : undefined,
        statusLines: Array.isArray(res.statusLines) ? res.statusLines : [],
        diffLines: Array.isArray(res.diffLines) ? res.diffLines : [],
        truncated: Boolean(res.truncated),
        error: res.error || null,
      };
    }
  } catch (e: any) {
    return {
      cwd: target,
      repoRoot: null,
      statusLines: [],
      diffLines: [],
      truncated: false,
      error: formatDaemonError(e, on),
    };
  }
  return {
    cwd: target,
    repoRoot: null,
    statusLines: [],
    diffLines: [],
    truncated: false,
    error: formatDaemonError(null, on),
  };
}

const _baseRefCapCache = new Map<string, boolean>();

export async function listMachineBranches(
  folder: string | null | undefined,
  machine: string | null = null
): Promise<{
  ok: boolean;
  isGit: boolean;
  repoRoot: string | null;
  current: string | null;
  defaultBranch: string | null;
  upstreamDefault: string | null;
  upstreamDefaultRef: string | null;
  supportsBaseRef: boolean;
  repoIdentity: string | null;
  remote: { forge: string; slug: string; url: string } | null;
  worktrees: Array<{ path: string; branch: string }>;
  branches: any[];
  error: string | null;
}> {
  const targetFolder = String(folder || "").trim();
  const emptyRes = {
    ok: false,
    isGit: false,
    repoRoot: null,
    current: null,
    defaultBranch: null,
    upstreamDefault: null,
    upstreamDefaultRef: null,
    supportsBaseRef: false,
    repoIdentity: null,
    remote: null,
    worktrees: [],
    branches: [],
    error: null,
  };
  if (!targetFolder || (typeof checking === "function" && checking())) {
    return emptyRes;
  }
  try {
    const res = (await sendDaemonRpc((c) => c.fsBranches(targetFolder, resolveDaemonTarget(machine)))) as Record<
      string,
      any
    > | null;
    if (res && typeof res === "object") {
      const defBr = res.upstreamDefault || res.defaultBranch || null;
      const supportsBaseRef =
        res.supportsBaseRef === true || Object.hasOwn(res, "upstreamDefault") || Object.hasOwn(res, "repoIdentity");
      if (res.isGit) {
        _baseRefCapCache.set(normalizeMachineKey(machine), supportsBaseRef);
      }
      return {
        ok: Boolean(res.ok),
        isGit: Boolean(res.isGit),
        repoRoot: res.repoRoot || null,
        current: res.current || null,
        defaultBranch: defBr,
        upstreamDefault: defBr,
        upstreamDefaultRef: res.upstreamDefaultRef || null,
        supportsBaseRef,
        repoIdentity: res.repoIdentity || null,
        remote: res.remote && typeof res.remote === "object" ? res.remote : null,
        worktrees: Array.isArray(res.worktrees) ? res.worktrees : [],
        branches: Array.isArray(res.branches) ? res.branches : [],
        error: res.error || null,
      };
    }
  } catch (e: any) {
    return {
      ...emptyRes,
      error: formatDaemonError(e, machine),
    };
  }
  return emptyRes;
}

export function backfillGitCacheFromBranches(
  machine: string | null | undefined,
  folder: string | null | undefined,
  br: Record<string, any> | null | undefined
): boolean {
  const norm = normalizeFolderPath(folder);
  const m = machine && String(machine).trim() && String(machine).trim() !== "local" ? String(machine).trim() : null;
  if (!norm || !br || typeof br !== "object") return false;
  const key = locKey(m, norm);
  const cur = getState().gitCache?.[key];
  const needsUpdate =
    !cur ||
    (br.repoIdentity && cur.repoIdentity !== br.repoIdentity) ||
    (br.remote?.url && cur.remoteUrl !== br.remote.url) ||
    (br.current && !cur.branch) ||
    Boolean(br.isGit) !== Boolean(cur.isGit);
  if (!needsUpdate) return false;
  mutateState((d) => {
    const prev = d.gitCache[key] || {};
    d.gitCache[key] = {
      ...prev,
      cwd: prev.cwd || norm,
      machine: m,
      isGit: Boolean(br.isGit || prev.isGit),
      branch: br.current || prev.branch || null,
      root: br.repoRoot || prev.root || norm,
      repoIdentity: br.repoIdentity || prev.repoIdentity || null,
      remoteUrl: br.remote?.url || prev.remoteUrl || null,
      remoteForge: br.remote?.forge || prev.remoteForge || null,
      remoteSlug: br.remote?.slug || prev.remoteSlug || null,
      defaultBranch: br.upstreamDefault || br.defaultBranch || prev.defaultBranch || null,
    };
  });
  return true;
}

export async function gitFetchMachine(
  folder: string | null | undefined,
  machine: string | null = null
): Promise<{ ok: boolean; error?: string | null }> {
  const targetFolder = String(folder || "").trim();
  if (!targetFolder || (typeof checking === "function" && checking())) {
    return { ok: false, error: null };
  }
  try {
    const res = (await sendDaemonRpc((c) => c.gitFetch(targetFolder, resolveDaemonTarget(machine)))) as Record<
      string,
      any
    > | null;
    if (res && typeof res === "object") {
      return { ok: Boolean(res.ok), error: res.error || null };
    }
  } catch (e: any) {
    return { ok: false, error: formatDaemonError(e, machine) };
  }
  return { ok: false, error: formatDaemonError(null, machine) };
}

export async function readMachineFile(
  rawPath: string | null | undefined,
  on: string | null = null,
  maxBytes = 524288
): Promise<Record<string, any> | null> {
  const target = String(rawPath || "").trim();
  if (!target || (typeof checking === "function" && checking())) {
    return null;
  }
  try {
    const res = (await sendDaemonRpc((c) => c.fsRead(target, maxBytes, resolveDaemonTarget(on)))) as Record<
      string,
      any
    > | null;
    if (res && typeof res === "object") {
      return {
        ...res,
        path: res.path || target,
        truncated: Boolean(res.truncated),
        binary: Boolean(res.binary),
        error: res.error || null,
      };
    }
  } catch (e: any) {
    return { path: target, truncated: false, binary: false, error: formatDaemonError(e, on) };
  }
  return { path: target, truncated: false, binary: false, error: formatDaemonError(null, on) };
}

export async function probeMachineAgents(
  on: string | null = null
): Promise<{ agents: any[]; agentBins: Record<string, string>; home: string; ok: boolean }> {
  if (typeof checking === "function" && checking()) {
    return { agents: [], agentBins: {}, home: "", ok: false };
  }
  try {
    const res = (await sendDaemonRpc((c) => c.probeAgents(resolveDaemonTarget(on)))) as Record<string, any> | null;
    if (res && typeof res === "object") {
      if (on && res.home) cacheMachineHome(on, res.home);
      const bins: Record<string, string> = {};
      if (res.agentBins && typeof res.agentBins === "object" && !Array.isArray(res.agentBins)) {
        for (const [k, v] of Object.entries(res.agentBins)) {
          if (typeof v === "string" && v.trim()) bins[k] = v.trim();
        }
      }
      return {
        agents: Array.isArray(res.agents) ? res.agents : [],
        agentBins: bins,
        home: res.home || "",
        ok: true,
      };
    }
  } catch {}
  return { agents: [], agentBins: {}, home: "", ok: false };
}

export type MachinePrListResult = any[] & { errors: Array<{ machine: string | null; message: string }> };

function normalizePrUrlKey(url: string | null | undefined): string {
  return String(url || "")
    .trim()
    .replace(/\/+$/, "")
    .toLowerCase();
}

function repoIdentityFromPrUrl(url: string | null | undefined): string | null {
  const s = String(url || "").trim();
  const m = s.match(
    /^https?:\/\/([^/]+)\/(.+?)(?:\/-\/merge_requests\/\d+|\/pull\/\d+|\/pulls\/\d+|\/pull-requests\/\d+)(?:[/?#].*)?$/i
  );
  if (!m) return null;
  const host = m[1].replace(/:\d+$/, "").toLowerCase();
  const slug = m[2].replace(/^\/+|\/+$/g, "").toLowerCase();
  if (!host || !slug) return null;
  return `${host}/${slug}`;
}

export async function listMachinePrs(
  locs: Array<{ dir?: string | null; machine?: string | null; repoIdentity?: string | null }> = []
): Promise<MachinePrListResult> {
  if (typeof checking === "function" && checking()) {
    const empty = Object.assign([] as any[], { errors: [] as Array<{ machine: string | null; message: string }> });
    return empty;
  }
  const byMachine = new Map<string | null, Map<string, { dir: string; repoIdentity: string | null }>>();
  for (const loc of locs || []) {
    if (!loc?.dir) continue;
    const mk = loc.machine || null;
    const canon = canonicalComparePath(loc.dir, mk);
    if (!canon) continue;
    if (!byMachine.has(mk)) byMachine.set(mk, new Map());
    const mMap = byMachine.get(mk)!;
    if (!mMap.has(canon)) {
      mMap.set(canon, { dir: loc.dir, repoIdentity: loc.repoIdentity || null });
    }
  }
  const found: any[] = [];
  const errors: Array<{ machine: string | null; message: string }> = [];
  const seenUrls = new Set<string>();
  await Promise.all(
    Array.from(byMachine.entries()).map(async ([machine, folderMap]) => {
      const entries = Array.from(folderMap.values());
      const folders = entries.map((e) => e.dir);
      const repoIdByCanon = new Map<string, string>();
      for (const e of entries) {
        if (e.repoIdentity) repoIdByCanon.set(canonicalComparePath(e.dir, machine), e.repoIdentity);
      }
      try {
        const res = (await sendDaemonRpc((c) => c.prList(folders, resolveDaemonTarget(machine)))) as Record<
          string,
          any
        > | null;
        if (Array.isArray(res?.errors)) {
          for (const errItem of res.errors) {
            if (errItem)
              errors.push({
                machine,
                message: typeof errItem === "string" ? errItem : errItem.message || String(errItem),
              });
          }
        } else if (res?.error) {
          errors.push({ machine, message: String(res.error) });
        }
        for (const pr of res?.prs || []) {
          const urlKey = normalizePrUrlKey(pr?.url);
          if (!urlKey || seenUrls.has(urlKey)) continue;
          seenUrls.add(urlKey);
          const prDir = pr?.repoRoot || pr?.folder || pr?.dir || null;
          const prCanon = prDir ? canonicalComparePath(prDir, machine) : "";
          const repoId =
            pr?.repoIdentity ||
            (prCanon ? repoIdByCanon.get(prCanon) : null) ||
            repoIdentityFromPrUrl(pr?.url) ||
            (entries.length === 1 ? entries[0].repoIdentity : null) ||
            null;
          found.push({ ...pr, machine, repoIdentity: repoId });
        }
      } catch (e: any) {
        errors.push({ machine, message: formatDaemonError(e, machine) });
      }
    })
  );
  return Object.assign(found, { errors });
}

interface PrRef {
  url?: string | null;
  branch?: string | null;
  machine?: string | null;
  root?: string | null;
  repoIdentity?: string | null;
}

/** Whether a thread opened this pull request itself, by its `trackedPrs`; one that only shares its branch was
 *  opened elsewhere. Null when its daemon does not report which ones it opened. */
export function threadOpenedPr(
  trackedPrs: TrackedPr[] | null | undefined,
  url: string | null | undefined
): boolean | null {
  if (!Array.isArray(trackedPrs)) return null;
  const key = normalizePrUrlKey(url);
  return Boolean(key) && trackedPrs.some((pr) => normalizePrUrlKey(pr.url) === key);
}

/**
 * Finds the thread behind a pull request: one that pushed it, or one on its branch in the same
 * repository. The open thread comes first, then those not settled, then the most recently active.
 */
export function threadPrMatcher(st: KeepState, allSpaces: SpaceInfo[]): (pr: PrRef) => string | null {
  const openTab = st.ui?.projectHomeKey ? null : focused()?.tab;
  const panesByTab = new Map<string, ReturnType<typeof panes>>();
  for (const p of panes()) {
    const list = panesByTab.get(p.tab);
    if (list) list.push(p);
    else panesByTab.set(p.tab, [p]);
  }
  const places = new Map<string, { space: SpaceInfo; tabId: string }>();
  for (const space of allSpaces) {
    for (const tab of space.tabs || []) {
      const m = lookupSessionView(st.sessions, tab.id);
      if (m) places.set(m.id, { space, tabId: tab.id });
    }
  }
  const threads = Object.values(st.sessions || {})
    .filter((m) => m.shelf !== "archived" && m.archivedAt == null && !isTabPendingDeletion(m.id))
    .map((m) => {
      const place = places.get(m.id);
      const tabId = place?.tabId ?? m.id;
      // Only a sleeping thread has a snapshot; a live one is where its terminal is.
      const at = resolveSessionLocation(place?.space, m, panesByTab.get(tabId) || [], st);
      return { m, tabId, at };
    })
    .sort(
      (a, b) =>
        Number(b.tabId === openTab) - Number(a.tabId === openTab) ||
        Number(a.m.shelf === "settled") - Number(b.m.shelf === "settled") ||
        (b.m.lastActivityAt || 0) - (a.m.lastActivityAt || 0)
    );
  return (pr) => {
    const repo = pr.repoIdentity || repoIdentityFromPrUrl(pr.url);
    const hit = threads.find(({ m, at }) => {
      if (threadOpenedPr(m.trackedPrs, pr.url)) return true;
      if (!pr.branch || at.branch !== pr.branch) return false;
      const own =
        at.gitInfo?.repoIdentity ||
        findUnifiedProjectByKey(projectStorageKey(at.machine, at.cwd), st, allSpaces)?.repoIdentity;
      if (repo && own) return own === repo;
      return !pr.root || (at.machine === (pr.machine ?? null) && (at.gitInfo?.root || at.cwd) === pr.root);
    });
    return hit?.tabId ?? null;
  };
}

/** Open pull requests that a thread is behind, each counted once. */
export function openThreadPrCount(st: KeepState, allSpaces: SpaceInfo[]): number {
  const open = new Map<string, PrRef>();
  const add = (pr: PrRef & { state?: string | null }): void => {
    const key = normalizePrUrlKey(pr.url);
    if (key && pr.state === "OPEN") open.set(key, pr);
  };
  for (const pr of Object.values(st.prCache || {})) if (pr && !pr.none) add(pr);
  for (const m of Object.values(st.sessions || {})) {
    for (const pr of m?.trackedPrs || []) add({ url: pr.url, state: pr.state });
  }
  if (open.size === 0) return 0;
  const match = threadPrMatcher(st, allSpaces);
  let n = 0;
  for (const pr of open.values()) if (match(pr) != null) n++;
  return n;
}

export async function listUnifiedRepoPrs(projects: UnifiedProject[] = []): Promise<MachinePrListResult> {
  const targets: Array<{ dir: string; machine: string | null; repoIdentity: string | null }> = [];
  const seenRepos = new Set<string>();
  for (const up of projects || []) {
    if (!up || up.isScratch || !up.bindings?.length) continue;
    const onlineBindings = up.bindings.filter((b) => b.online && b.folder);
    const chosen =
      onlineBindings.find((b) => b.machine == null) || onlineBindings[0] || up.bindings.find((b) => b.folder) || null;
    if (!chosen || !chosen.online || !chosen.folder) continue;
    if (up.repoIdentity) {
      if (seenRepos.has(up.repoIdentity)) continue;
      seenRepos.add(up.repoIdentity);
      targets.push({ dir: chosen.folder, machine: chosen.machine ?? null, repoIdentity: up.repoIdentity });
    } else {
      for (const b of onlineBindings) {
        if (!b.folder) continue;
        const k = locKey(b.machine ?? null, canonicalComparePath(b.folder, b.machine ?? null));
        if (seenRepos.has(k)) continue;
        seenRepos.add(k);
        targets.push({ dir: b.folder, machine: b.machine ?? null, repoIdentity: null });
      }
    }
  }
  return listMachinePrs(targets);
}

export function normalizeFolderPath(p: string | null | undefined): string {
  const s = String(p || "")
    .trim()
    .replace(/\\/g, "/");
  if (!s) return "";
  if (/^[a-zA-Z]:\/?$/.test(s)) return `${s[0]}:/`;
  return s.length > 1 ? s.replace(/\/+$/, "") : s;
}

export function canonicalComparePath(p: string | null | undefined, machine: string | null = null): string {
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

export function projectStorageKey(machine: string | null | undefined, folder: string | null | undefined): string {
  return `${machine || "local"}::${normalizeFolderPath(folder)}`;
}

function wireProjectKeyForMachine(
  pKey: string | null | undefined,
  machine: string | null = null
): string | null | undefined {
  if (!machine || !pKey) return pKey;
  const prefix = `${machine}::`;
  return pKey.startsWith(prefix) ? `local::${pKey.slice(prefix.length)}` : pKey;
}

export function registerProject({
  name,
  folder,
  machine = null,
  color = undefined,
  customColor = undefined,
  customName = undefined,
  faviconPath = undefined,
  allowHomeGit = false,
}: {
  name?: string;
  folder?: string;
  machine?: string | null;
  color?: string | null;
  customColor?: boolean;
  customName?: boolean;
  faviconPath?: string;
  allowHomeGit?: boolean;
} = {}): ProjectMeta | null {
  const normFolder = normalizeFolderPath(folder);
  const targetMachine = machine || null;
  if (
    !normFolder ||
    isScratchFolder(normFolder, null, targetMachine) ||
    isManagedWorktreePath(normFolder, null, targetMachine)
  ) {
    return null;
  }
  const stNow = getState();
  const gi = stNow.gitCache?.[locKey(targetMachine, normFolder)] || stNow.gitCache?.[normFolder] || null;
  if (isHomeFolder(normFolder) && !gi?.isGit && !gi?.commonDir && !allowHomeGit) {
    return null;
  }
  const key = projectStorageKey(targetMachine, normFolder);
  const now = Date.now();
  const fallbackName = normFolder === "/" ? "/" : normFolder.split("/").filter(Boolean).pop() || "Project";
  const finalName = String(name || "").trim() || fallbackName;
  const prev = stNow.projects?.[key];
  const existingColors = Object.entries(stNow.projects || {})
    .filter(([k]) => k !== key)
    .map(([, v]) => v?.color)
    .filter((c): c is string => Boolean(c));
  const resolvedColor =
    color !== undefined
      ? color || pickDistinctProjectColor(existingColors, normFolder)
      : prev?.color || pickDistinctProjectColor(existingColors, normFolder);
  const saved: ProjectMeta = {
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
    icon: prev?.icon ?? null,
    createdAt: prev?.createdAt || now,
    updatedAt: now,
  };
  enqueueDaemonMutation({
    method: "project.upsert",
    params: {
      ...toRpcTargetParams(resolveDaemonTarget(targetMachine)),
      folder: normFolder,
      name: saved.name || finalName,
      custom_name: customName,
      color,
      custom_color: customColor,
      allow_home_git: Boolean(allowHomeGit),
    },
    projectKey: key,
    projectPatch: saved,
  });
  return getState().projects[key] || saved;
}

function resolvePersistedProjectTarget(
  projectKey: string | null | undefined
): { proj: ProjectMeta; pKey: string } | null {
  if (!projectKey) return null;
  const st = getState();
  const allSpaces = spaces();
  const proj = getAllProjects(st, allSpaces).find((p) => p.key === projectKey || p.persistedKey === projectKey);
  if (!proj || proj.isScratch || !proj.folder) return null;
  const pKey =
    proj.persistedKey ||
    projectStorageKey(proj.machine ?? null, canonicalComparePath(proj.folder, proj.machine ?? null));
  return { proj, pKey };
}

export function setProjectColor(projectKey: string, colorHexOrNull: string | null = null): ProjectMeta | null {
  const hit = resolvePersistedProjectTarget(projectKey);
  if (!hit) return null;
  const { proj, pKey } = hit;
  const st = getState();
  const existing = st.projects?.[pKey];
  const otherColors = Object.entries(st.projects || {})
    .filter(([k]) => k !== pKey)
    .map(([, v]) => v?.color)
    .filter((c): c is string => Boolean(c));
  const nextColor = colorHexOrNull
    ? String(colorHexOrNull).trim()
    : pickDistinctProjectColor(otherColors, proj.folder || proj.name);
  const updatedProj: ProjectMeta = {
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
  const m = proj.machine ?? null;
  const wireColor = colorHexOrNull ? String(colorHexOrNull).trim() : null;
  enqueueDaemonMutation({
    method: "project.set_color",
    params: { ...toRpcTargetParams(resolveDaemonTarget(m)), key: wireProjectKeyForMachine(pKey, m), color: wireColor },
    projectKey: pKey,
    projectPatch: updatedProj,
  });
  return getState().projects[pKey] || updatedProj;
}

export function renameProject(projectKey: string, newName: string): ProjectMeta | null {
  const cleanName = String(newName || "").trim();
  if (!cleanName) return null;
  const hit = resolvePersistedProjectTarget(projectKey);
  if (!hit) return null;
  const { proj, pKey } = hit;
  const st = getState();
  const existing = st.projects?.[pKey];
  const otherColors = Object.entries(st.projects || {})
    .filter(([k]) => k !== pKey)
    .map(([, v]) => v?.color)
    .filter((c): c is string => Boolean(c));
  const updatedProj: ProjectMeta = {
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
  return getState().projects[pKey] || updatedProj;
}

export function setProjectIcon(projectKey: string, iconSlugOrNull: string | null = null): ProjectMeta | null {
  const hit = resolvePersistedProjectTarget(projectKey);
  if (!hit) return null;
  const { proj, pKey } = hit;
  const st = getState();
  const existing = st.projects?.[pKey];
  const cleanIcon = iconSlugOrNull && String(iconSlugOrNull).trim() ? String(iconSlugOrNull).trim() : null;
  const updatedProj: ProjectMeta = {
    key: pKey,
    name: existing?.name || proj.name || "Project",
    customName: Boolean(existing?.customName),
    folder: existing?.folder || canonicalComparePath(proj.folder, proj.machine ?? null),
    machine: proj.machine ?? null,
    color: existing?.color || proj.color || null,
    customColor: Boolean(existing?.customColor),
    faviconPath: existing?.faviconPath || proj.faviconPath || "",
    faviconCheckedAt: existing?.faviconCheckedAt || 0,
    createdAt: existing?.createdAt || proj.createdAt || Date.now(),
    ...(existing || {}),
    icon: cleanIcon,
    updatedAt: Date.now(),
  };
  const m = proj.machine ?? null;
  enqueueDaemonMutation({
    method: "project.set_icon",
    params: { ...toRpcTargetParams(resolveDaemonTarget(m)), key: wireProjectKeyForMachine(pKey, m), icon: cleanIcon },
    projectKey: pKey,
    projectPatch: updatedProj,
  });
  return getState().projects[pKey] || updatedProj;
}

export function openLocalFolder(folder: string | null | undefined, machine: string | null = null): boolean {
  const norm = normalizeFolderPath(folder || "");
  if (!norm || machine) return false;
  const plat = hostWindow()?.platform || "macos";
  if (plat === "macos") exec("open", [norm]).catch(() => {});
  else if (plat === "windows") exec("explorer", [norm]).catch(() => {});
  else exec("xdg-open", [norm]).catch(() => {});
  return true;
}

export function cleanupRemovedProjectLocalPrefs(bindingKeys: string[] = [], projectIds: string[] = []): void {
  const bSet = new Set(bindingKeys.filter(Boolean));
  const pSet = new Set([...bindingKeys.filter(Boolean), ...projectIds.filter(Boolean)]);
  if (pSet.size === 0 && bSet.size === 0) return;

  const s = getSettings();
  const patch: Partial<KeepSettings> = {};
  if (Array.isArray(s.collapsedProjectKeys)) {
    const nextCols = s.collapsedProjectKeys.filter((k: string) => !pSet.has(k));
    if (nextCols.length !== s.collapsedProjectKeys.length) patch.collapsedProjectKeys = nextCols;
  }
  if (s.worktreeModeByBinding && typeof s.worktreeModeByBinding === "object") {
    const nextWt = { ...s.worktreeModeByBinding };
    let changed = false;
    for (const bk of bSet) {
      if (Object.hasOwn(nextWt, bk)) {
        delete nextWt[bk];
        changed = true;
      }
    }
    if (changed) patch.worktreeModeByBinding = nextWt;
  }
  if (s.lastMachineByProject && typeof s.lastMachineByProject === "object") {
    const nextLast = { ...s.lastMachineByProject };
    let changed = false;
    for (const [pid, bk] of Object.entries(nextLast)) {
      if (pSet.has(pid) || (typeof bk === "string" && bSet.has(bk))) {
        delete nextLast[pid];
        changed = true;
      }
    }
    if (changed) patch.lastMachineByProject = nextLast;
  }
  if (Object.keys(patch).length > 0) {
    updateSettings(patch);
  }
}

export function cleanupRemovedMachineLocalPrefs(machine: string | null | undefined): void {
  const trimmed = typeof machine === "string" ? machine.trim() : "";
  if (!trimmed || trimmed === "local") return;
  const mk = normalizeMachineKey(trimmed);
  const bindingPrefix = `${trimmed}::`;

  const s = getSettings();
  const patch: Partial<KeepSettings> = {};
  if (s.lastAddProjectMachine && normalizeMachineKey(s.lastAddProjectMachine) === mk) {
    patch.lastAddProjectMachine = null;
  }
  if (s.lastScratchMachine && normalizeMachineKey(s.lastScratchMachine) === mk) {
    patch.lastScratchMachine = null;
  }
  if (s.lastBrowsePathByMachine && typeof s.lastBrowsePathByMachine === "object") {
    const nextBrowse = { ...s.lastBrowsePathByMachine };
    let changed = false;
    for (const k of Object.keys(nextBrowse)) {
      if (normalizeMachineKey(k) === mk || k === trimmed) {
        delete nextBrowse[k];
        changed = true;
      }
    }
    if (changed) patch.lastBrowsePathByMachine = nextBrowse;
  }
  if (s.pinnedAgentsByMachine && typeof s.pinnedAgentsByMachine === "object") {
    const nextPinned = { ...s.pinnedAgentsByMachine };
    let changed = false;
    for (const k of Object.keys(nextPinned)) {
      if (normalizeMachineKey(k) === mk || k === trimmed) {
        delete nextPinned[k];
        changed = true;
      }
    }
    if (changed) patch.pinnedAgentsByMachine = nextPinned;
  }
  if (s.seenInstalledAgentsByMachine && typeof s.seenInstalledAgentsByMachine === "object") {
    const nextSeen = { ...s.seenInstalledAgentsByMachine };
    let changed = false;
    for (const k of Object.keys(nextSeen)) {
      if (normalizeMachineKey(k) === mk || k === trimmed) {
        delete nextSeen[k];
        changed = true;
      }
    }
    if (changed) patch.seenInstalledAgentsByMachine = nextSeen;
  }
  if (s.worktreeModeByBinding && typeof s.worktreeModeByBinding === "object") {
    const nextWt = { ...s.worktreeModeByBinding };
    let changed = false;
    for (const bk of Object.keys(nextWt)) {
      if (bk.startsWith(bindingPrefix)) {
        delete nextWt[bk];
        changed = true;
      }
    }
    if (changed) patch.worktreeModeByBinding = nextWt;
  }
  if (s.lastMachineByProject && typeof s.lastMachineByProject === "object") {
    const nextLast = { ...s.lastMachineByProject };
    let changed = false;
    for (const [pid, bk] of Object.entries(nextLast)) {
      if (typeof bk === "string" && bk.startsWith(bindingPrefix)) {
        delete nextLast[pid];
        changed = true;
      }
    }
    if (changed) patch.lastMachineByProject = nextLast;
  }
  if (Object.keys(patch).length > 0) {
    updateSettings(patch);
  }
}

export async function removeProject(
  projectKey: string,
  { closeSpaces = false }: { closeSpaces?: boolean } = {}
): Promise<boolean> {
  if (!projectKey) return false;
  const st = getState();
  const allSpaces = spaces();
  const proj = getAllProjects(st, allSpaces).find((p) => p.key === projectKey || p.persistedKey === projectKey);
  const unifiedBefore = findUnifiedProjectByKey(projectKey, st, allSpaces);
  const targetSpaces = proj ? proj.spaceIds || [] : [];
  const pKey = proj?.persistedKey || (proj?.folder ? projectStorageKey(proj.machine, proj.folder) : projectKey);
  if (closeSpaces && !proj) return false;

  if (targetSpaces.length > 0 && !closeSpaces) {
    openConfirmDialog({
      title: t("confirm.removeProjectTitle"),
      message: t("confirm.removeProjectMsg", { name: proj?.name || projectKey }),
      confirmLabel: t("common.remove"),
      destructive: true,
      action: { type: "removeProject", projectKey, closeSpaces: true },
    });
    return false;
  }

  if (targetSpaces.length > 0) {
    for (const spId of targetSpaces) {
      const spObj = spaces().find((sp) => sp.id === spId);
      const tabs = [...(spObj?.tabs || [])];
      for (const tb of tabs) {
        const ok = await deleteThread(tb.id, true);
        if (ok === false) return false;
      }
      if (spaces().some((sp) => sp.id === spId)) {
        run("space.close", { id: spId, confirmed: true });
      }
    }
  }
  if (targetSpaces.length > 0 && proj?.persistedKey && !getState().projects[pKey]) return false;

  const removedBindingKey = proj?.folder ? bindingPrefKey(proj.machine ?? null, proj.folder) : "";
  const isLastInUnified = !unifiedBefore || unifiedBefore.bindings.length <= 1;
  const idsToClean = [projectKey, pKey, ...(isLastInUnified && unifiedBefore ? [unifiedBefore.projectId] : [])];

  mutateUi((u) => {
    if (u.projectFilter && idsToClean.includes(u.projectFilter)) {
      u.projectFilter = null;
    }
    if (u.projectHomeKey && idsToClean.includes(u.projectHomeKey)) {
      u.projectHomeKey = null;
      u.projectHomeBindingKey = null;
      u.projectHomePrevTabId = null;
    } else if (removedBindingKey && u.projectHomeBindingKey === removedBindingKey && unifiedBefore) {
      const remaining = unifiedBefore.bindings.find((b) => b.bindingKey !== removedBindingKey) || null;
      u.projectHomeBindingKey = remaining?.bindingKey || null;
    }
  });

  cleanupRemovedProjectLocalPrefs(
    removedBindingKey ? [removedBindingKey] : [],
    isLastInUnified && unifiedBefore ? [unifiedBefore.projectId, projectKey, pKey] : [projectKey, pKey]
  );

  if (pKey) {
    const m = proj?.machine ?? null;
    enqueueDaemonMutation({
      method: "project.remove",
      params: { ...toRpcTargetParams(resolveDaemonTarget(m)), key: wireProjectKeyForMachine(pKey, m) },
      projectKey: pKey,
      projectRemove: true,
    });
  }
  showToast(t("toast.projectRemoved", { name: proj?.name || projectKey }));
  return true;
}

export function renameUnifiedProject(keyOrId: string, newName: string): boolean {
  const cleanName = String(newName || "").trim();
  if (!cleanName) return false;
  const uProj = findUnifiedProjectByKey(keyOrId);
  if (!uProj) return Boolean(renameProject(keyOrId, cleanName));
  let anyOk = false;
  for (const b of uProj.bindings) {
    if (renameProject(b.persistedKey || b.projectKey, cleanName)) anyOk = true;
  }
  return anyOk;
}

export function setUnifiedProjectColor(keyOrId: string, colorHexOrNull: string | null = null): boolean {
  const uProj = findUnifiedProjectByKey(keyOrId);
  if (!uProj) return Boolean(setProjectColor(keyOrId, colorHexOrNull));
  const st = getState();
  const memberSet = new Set(uProj.bindings.map((b) => b.persistedKey || b.projectKey));
  const otherColors = Object.entries(st.projects || {})
    .filter(([k]) => !memberSet.has(k))
    .map(([, v]) => v?.color)
    .filter((c): c is string => Boolean(c));
  const nextColor = colorHexOrNull
    ? String(colorHexOrNull).trim()
    : pickDistinctProjectColor(otherColors, uProj.bindings[0]?.folder || uProj.name);
  let anyOk = false;
  for (const b of uProj.bindings) {
    if (setProjectColor(b.persistedKey || b.projectKey, nextColor)) anyOk = true;
  }
  return anyOk;
}

export function setUnifiedProjectIcon(keyOrId: string, iconSlugOrNull: string | null = null): boolean {
  const uProj = findUnifiedProjectByKey(keyOrId);
  if (!uProj) return Boolean(setProjectIcon(keyOrId, iconSlugOrNull));
  const cleanIcon = iconSlugOrNull && String(iconSlugOrNull).trim() ? String(iconSlugOrNull).trim() : null;
  let anyOk = false;
  for (const b of uProj.bindings) {
    if (setProjectIcon(b.persistedKey || b.projectKey, cleanIcon)) anyOk = true;
  }
  return anyOk;
}

/** When a project icon was last looked for, or 0. */
export function lastProjectIconCheck(st: KeepState = getState()): number {
  return Object.values(st.projects || {}).reduce((max, p) => Math.max(max, p?.faviconCheckedAt || 0), 0);
}

/** What a look for project icons came to: counts of projects, and the machines that gave no answer. */
export type ProjectIconRefresh = {
  single: boolean;
  answered: boolean;
  checked: number;
  found: number;
  changed: number;
  /** Projects that a machine could not check, such as one whose folder is gone. */
  skipped: number;
  failed: string[];
};

/** Looks for the repository icon of one project, or of every project, again on each machine that has it. */
export async function refreshProjectIcons(keyOrId: string | null = null): Promise<ProjectIconRefresh> {
  const keysByMachine = new Map<string | null, string[] | null>();
  if (keyOrId) {
    const bindings = findUnifiedProjectByKey(keyOrId)?.bindings.map((b) => b.persistedKey || b.projectKey);
    for (const key of bindings || [keyOrId]) {
      const hit = resolvePersistedProjectTarget(key);
      if (!hit) continue;
      const machine = hit.proj.machine ?? null;
      const wireKey = wireProjectKeyForMachine(hit.pKey, machine);
      if (wireKey) keysByMachine.set(machine, [...(keysByMachine.get(machine) || []), wireKey]);
    }
  } else {
    keysByMachine.set(null, null);
    for (const p of Object.values(getState().projects || {})) keysByMachine.set(p?.machine ?? null, null);
    // The projects of a machine that has not connected since the start are not known here.
    for (const peer of getDaemonPeers()) {
      if (peer?.name && getMachineHealth(peer.name).state !== "not_installed") keysByMachine.set(peer.name, null);
    }
  }

  let checked = 0;
  let found = 0;
  let changed = 0;
  let skipped = 0;
  const failed: string[] = [];
  await Promise.all(
    [...keysByMachine].map(async ([machine, keys]) => {
      try {
        if (!isMachineOnline(machine)) throw new Error("offline");
        const res = await sendDaemonRpc((c) => c.refreshProjectFavicons(keys, resolveDaemonTarget(machine)));
        if (!res) throw new Error("no answer");
        checked += Number(res.checked) || 0;
        found += Number(res.found) || 0;
        changed += Number(res.changed) || 0;
        skipped += Number(res.skipped) || 0;
      } catch {
        failed.push(formatHostLabel(machine));
      }
    })
  );

  // Without a machine to ask, the project is not registered and `checked` stays 0.
  const answered = failed.length < keysByMachine.size || keysByMachine.size === 0;
  return { single: Boolean(keyOrId), answered, checked, found, changed, skipped, failed: failed.sort() };
}

export function projectIconRefreshText(res: ProjectIconRefresh): string {
  const parts: string[] = [];
  if (res.answered) {
    const expected = res.single || Object.keys(getState().projects || {}).length > 0;
    if (expected && res.checked === 0) parts.push(t("icons.notChecked"));
    else if (res.single && res.found === 0) parts.push(t("icons.notFound"));
    else if (res.changed > 0) parts.push(t("icons.updated", { n: res.changed }));
    else parts.push(t("icons.upToDate", { n: res.checked }));
    if (res.checked > 0 && res.skipped > 0) parts.push(t("icons.skipped", { n: res.skipped }));
  }
  if (res.failed.length > 0) parts.push(t("icons.failed", { hosts: res.failed.join(", ") }));
  return parts.join(" · ");
}

export async function removeProjectBinding(
  bindingOrProjectKey: string,
  opts: { closeSpaces?: boolean } = {}
): Promise<boolean> {
  return removeProject(bindingOrProjectKey, opts);
}

export async function removeUnifiedProject(
  keyOrId: string,
  { closeSpaces = false }: { closeSpaces?: boolean } = {}
): Promise<boolean> {
  const uProj = findUnifiedProjectByKey(keyOrId);
  if (!uProj) return removeProject(keyOrId, { closeSpaces });
  if (uProj.bindings.length <= 1) {
    const singleKey = uProj.bindings[0]?.persistedKey || uProj.bindings[0]?.projectKey || keyOrId;
    return removeProject(singleKey, { closeSpaces });
  }
  if (uProj.spaceIds.length > 0 && !closeSpaces) {
    openConfirmDialog({
      title: t("confirm.removeProjectTitle"),
      message: t("confirm.removeProjectMsg", { name: uProj.name || keyOrId }),
      confirmLabel: t("common.remove"),
      destructive: true,
      action: { type: "removeUnifiedProject", projectKey: uProj.projectId, closeSpaces: true },
    });
    return false;
  }
  let allOk = true;
  for (const b of [...uProj.bindings]) {
    const ok = await removeProject(b.persistedKey || b.projectKey, { closeSpaces: true });
    if (!ok) allOk = false;
  }
  return allOk;
}

export function resolveEffectiveProject(
  space: any,
  gitInfo: any,
  groupingMode: string,
  settings: KeepSettings | null = null
): Record<string, any> {
  const machine = space?.machine ?? null;
  const mPrefix = machine || "local";
  const folder = space?.folder || "";
  const normFolder = normalizeFolderPath(folder);
  const isHomeNonGit = isHomeFolder(normFolder) && !gitInfo?.isGit && !gitInfo?.commonDir;
  if (isScratchFolder(folder, settings, machine) || space?.name === "No project" || isHomeNonGit) {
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
  const wtRepoName = extractWorktreeRepoName(folder, settings, machine);
  const folderLeaf = folder ? folder.split("/").filter(Boolean).pop() : "";
  const root = gitInfo?.root || folder;
  let name = space?.name || folderLeaf || "Project";
  if (groupingMode === "repository" && gitInfo?.isWorktree && mainRepoDir) {
    name = mainRepoDir.split("/").filter(Boolean).pop() || name;
  } else if (wtRepoName && (!space?.name || space.name === folderLeaf)) {
    name = wtRepoName;
  }
  if (groupingMode === "separate") {
    return {
      key: `space:${space?.id}`,
      machine,
      name,
      folder: gitInfo?.canonicalCwd || folder,
      root,
      commonDir: gitInfo?.commonDir || null,
      isScratch: false,
    };
  }
  if (groupingMode === "repository" && gitInfo?.commonDir) {
    const repoFolder = canonicalComparePath((gitInfo?.isWorktree && mainRepoDir) || root || folder, machine);
    return {
      key: `repo:${mPrefix}:${canonicalComparePath(gitInfo.commonDir, machine)}`,
      machine,
      name,
      folder: repoFolder,
      root: canonicalComparePath(root, machine),
      commonDir: gitInfo.commonDir,
      isScratch: false,
    };
  }
  if (
    groupingMode === "repository" &&
    !gitInfo?.commonDir &&
    isManagedWorktreePath(folder, settings, machine) &&
    wtRepoName
  ) {
    return {
      key: `wt:${mPrefix}:${wtRepoName}`,
      machine,
      name,
      folder: canonicalComparePath(root || folder, machine),
      root: canonicalComparePath(root, machine),
      commonDir: null,
      isScratch: false,
      isManagedWorktree: true,
      worktreeRepoName: wtRepoName,
    };
  }
  return {
    key: `path:${mPrefix}:${canonicalComparePath(root || space?.id, machine)}`,
    machine,
    name,
    folder: canonicalComparePath(root || folder, machine),
    root: canonicalComparePath(root, machine),
    commonDir: gitInfo?.commonDir || null,
    isScratch: false,
  };
}

export function getAllProjects(
  st: KeepState | null = null,
  allSpaces: any[] | null = null,
  settings: KeepSettings | null = null
): ProjectMeta[] {
  const curSt = st || getState();
  const spaceList = allSpaces || spaces();
  const s = settings || getSettings();
  const snap = getActiveFrameSnapshot();
  const rawSettingsNull = settings == null;
  if (
    snap &&
    snap.core.allProjects &&
    snap.core.allProjectsSt === curSt &&
    snap.core.allProjectsSpaces === spaceList &&
    snap.core.allProjectsSettings === s &&
    snap.core.allProjectsRawNull === rawSettingsNull
  ) {
    return snap.core.allProjects;
  }
  const resolvedByMachine = new Map<string, Record<string, any>>();
  const resolveMsFor = (pm: string | null | undefined): Record<string, any> => {
    const mk = pm ? normalizeMachineKey(pm) : "local";
    let hit = resolvedByMachine.get(mk);
    if (!hit) {
      const base = mk === "local" ? (s as ResolvedKeepSettings) : getMachineSettings(pm, settings);
      hit = brandResolvedSettings(base, mk);
      resolvedByMachine.set(mk, hit);
    }
    return hit;
  };
  const groupingMode = s.sidebarProjectGroupingMode || "repository";
  const map = new Map<string, ProjectMeta>();
  const byMachinePath = new Map<string | null, Map<string, Set<ProjectMeta>>>();
  const byMachineCommonDir = new Map<string | null, Map<string, Set<ProjectMeta>>>();
  const canonFolderByEntry = new Map<ProjectMeta, string>();
  const addNested = (
    rootMap: Map<string | null, Map<string, Set<ProjectMeta>>>,
    machine: string | null,
    key: string,
    entry: ProjectMeta
  ) => {
    if (!key) return;
    let byKey = rootMap.get(machine);
    if (!byKey) {
      byKey = new Map();
      rootMap.set(machine, byKey);
    }
    let set = byKey.get(key);
    if (!set) {
      set = new Set();
      byKey.set(key, set);
    }
    set.add(entry);
  };
  const registerEntryIndexes = (entry: ProjectMeta) => {
    if (entry.isScratch) return;
    const em = entry.machine ?? null;
    const cf = canonicalComparePath(entry.folder, em);
    const cr = canonicalComparePath(entry.root, em);
    canonFolderByEntry.set(entry, cf);
    addNested(byMachinePath, em, cf, entry);
    addNested(byMachinePath, em, cr, entry);
    if (groupingMode === "repository" && entry.commonDir) {
      addNested(byMachineCommonDir, em, canonicalComparePath(entry.commonDir, em), entry);
    }
  };

  for (const sp of spaceList as any[]) {
    const gi = curSt.gitCache?.[locKey(sp.machine, sp.folder)] || curSt.gitCache?.[sp.folder] || null;
    const proj = resolveEffectiveProject(sp, gi, groupingMode, resolveMsFor(sp.machine));
    let entry = map.get(proj.key);
    if (!entry) {
      entry = {
        ...proj,
        persisted: false,
        persistedKey: null,
        customName: false,
        color: null,
        customColor: false,
        faviconPath: "",
        icon: null,
        spaceIds: [sp.id],
        updatedAt: 0,
        createdAt: Infinity,
      };
      map.set(proj.key, entry);
      registerEntryIndexes(entry);
    } else {
      entry.spaceIds.push(sp.id);
    }
    if (gi?.canonicalCwd && !entry.isScratch) {
      const canonicalFolder = canonicalComparePath(gi.canonicalCwd, sp.machine);
      addNested(byMachinePath, entry.machine ?? null, canonicalFolder, entry);
    }
  }

  for (const p of Object.values(curSt.projects || {})) {
    if (!p?.folder) continue;
    const pm: string | null = p.machine ?? null;
    const pf = normalizeFolderPath(p.folder);
    const gi = curSt.gitCache?.[locKey(pm, pf)] || curSt.gitCache?.[pf] || null;
    if (isScratchFolder(pf, resolveMsFor(pm), pm) || (isHomeFolder(pf) && !gi?.isGit && !gi?.commonDir)) continue;
    if (isManagedWorktreePath(pf, resolveMsFor(pm), pm) && !p.customName && !p.customColor) continue;
    const pfCanon = canonicalComparePath(pf, pm);
    const pIsWt = Boolean(gi?.isWorktree);
    const matches = new Set<ProjectMeta>();
    const byKeyHit = p.key ? map.get(p.key) : undefined;
    if (byKeyHit && (byKeyHit.machine ?? null) === pm && !byKeyHit.isScratch) {
      matches.add(byKeyHit);
    }
    const pathHits = byMachinePath.get(pm)?.get(pfCanon);
    if (pathHits) {
      for (const e of pathHits) matches.add(e);
    }
    if (groupingMode === "repository" && gi?.commonDir) {
      const cdHits = byMachineCommonDir.get(pm)?.get(canonicalComparePath(gi.commonDir, pm));
      if (cdHits) {
        for (const e of cdHits) matches.add(e);
      }
    }
    if (matches.size > 0) {
      for (const matched of matches) {
        matched.persisted = true;
        const folderMatch = canonFolderByEntry.get(matched) === pfCanon;
        const prevExact = Boolean(matched._persistedExact);
        if (!matched.persistedKey || (!pIsWt && (matched._persistedWt || (folderMatch && !prevExact)))) {
          matched.persistedKey = p.key;
          matched._persistedWt = pIsWt;
          matched._persistedExact = folderMatch;
        }
        if (p.customName && p.name) {
          matched.name = p.name;
          matched.customName = true;
        }
        if (p.color) matched.color = p.color;
        matched.customColor = Boolean(p.customColor);
        if (p.faviconPath) matched.faviconPath = p.faviconPath;
        if (p.icon !== undefined) matched.icon = p.icon || null;
        if (p.updatedAt) matched.updatedAt = Math.max(matched.updatedAt || 0, p.updatedAt);
        if (p.createdAt) matched.createdAt = Math.min(matched.createdAt || Infinity, p.createdAt);
      }
    } else {
      const pKey = p.key || projectStorageKey(pm, pf);
      if (!map.has(pKey)) {
        const created: ProjectMeta = {
          key: pKey,
          persistedKey: pKey,
          persisted: true,
          machine: pm,
          name: p.name || pf.split("/").filter(Boolean).pop() || "Project",
          customName: Boolean(p.customName),
          folder: pf,
          root: gi?.root || pf,
          commonDir: gi?.commonDir || null,
          color: p.color || null,
          customColor: Boolean(p.customColor),
          faviconPath: p.faviconPath || "",
          icon: p.icon || null,
          spaceIds: [],
          updatedAt: p.updatedAt || p.createdAt || 0,
          createdAt: p.createdAt || p.updatedAt || 0,
        };
        map.set(pKey, created);
        registerEntryIndexes(created);
      }
    }
  }

  if (groupingMode === "repository") {
    const leafOf = (p: string | null | undefined) =>
      normalizeFolderPath(p || "")
        .split("/")
        .filter(Boolean)
        .pop() || "";
    const candidatesByMachineLeaf = new Map<string | null, Map<string, ProjectMeta[]>>();
    const addLeafCand = (m: string | null, leaf: string, cand: ProjectMeta) => {
      if (!leaf) return;
      let byLeaf = candidatesByMachineLeaf.get(m);
      if (!byLeaf) {
        byLeaf = new Map();
        candidatesByMachineLeaf.set(m, byLeaf);
      }
      let list = byLeaf.get(leaf);
      if (!list) {
        list = [];
        byLeaf.set(leaf, list);
      }
      list.push(cand);
    };
    for (const cand of map.values()) {
      if (cand.isScratch || cand.isManagedWorktree) continue;
      const cm = cand.machine ?? null;
      const lf = leafOf(cand.folder);
      const lr = leafOf(cand.root);
      addLeafCand(cm, lf, cand);
      if (lr !== lf) addLeafCand(cm, lr, cand);
    }
    for (const [entryKey, entry] of Array.from(map.entries())) {
      if (!entry.isManagedWorktree || !entry.worktreeRepoName) continue;
      if (entry.persisted || entry.customName || entry.customColor) continue;
      const targetMachine = entry.machine ?? null;
      const targetRepo = entry.worktreeRepoName;
      const candidates = candidatesByMachineLeaf.get(targetMachine)?.get(targetRepo) || [];
      if (candidates.length === 1) {
        const parent = candidates[0];
        if (parent !== entry) {
          for (const sid of entry.spaceIds || []) {
            if (!parent.spaceIds.includes(sid)) parent.spaceIds.push(sid);
          }
          parent.aliasKeys = parent.aliasKeys || [];
          if (!parent.aliasKeys.includes(entry.key)) parent.aliasKeys.push(entry.key);
          map.delete(entryKey);
        }
      }
    }
  }

  for (const entry of map.values()) {
    delete entry._persistedWt;
    delete entry._persistedExact;
    delete entry.isManagedWorktree;
    delete entry.worktreeRepoName;
    if (entry.createdAt === Infinity) entry.createdAt = entry.updatedAt || 0;
  }

  const out = Array.from(map.values());
  if (snap) {
    snap.core.allProjects = out;
    snap.core.allProjectsSt = curSt;
    snap.core.allProjectsSpaces = spaceList;
    snap.core.allProjectsSettings = s;
    snap.core.allProjectsRawNull = rawSettingsNull;
  }
  return out;
}

export interface UnifiedBinding {
  bindingKey: string;
  projectKey: string;
  persistedKey: string | null;
  persisted: boolean;
  machine: string | null;
  folder: string;
  root: string;
  commonDir: string | null;
  spaceIds: string[];
  online: boolean;
  isGit: boolean;
  currentBranch: string | null;
  dirty: boolean;
  aheadCount: number;
  defaultBranch: string | null;
}

export interface UnifiedProject {
  projectId: string;
  name: string;
  color: string | null;
  customColor: boolean;
  faviconPath: string;
  faviconMachine?: string | null;
  faviconProjectKey?: string | null;
  icon?: string | null;
  isScratch: boolean;
  repoIdentity: string | null;
  remote: { forge: string; slug: string; url: string } | null;
  spaceIds: string[];
  memberKeys: string[];
  bindings: UnifiedBinding[];
  hostCount: number;
  bindingCount: number;
  isMultiHost: boolean;
  isMultiBinding: boolean;
  updatedAt: number;
  createdAt: number;
}

function lookupProjectGitInfo(curSt: KeepState, p: ProjectMeta): Record<string, any> | null {
  return (
    curSt.gitCache?.[locKey(p.machine, p.folder)] ||
    curSt.gitCache?.[p.folder] ||
    (p.root ? curSt.gitCache?.[locKey(p.machine, p.root)] || curSt.gitCache?.[p.root] : null) ||
    null
  );
}

export function getUnifiedProjects(
  st: KeepState | null = null,
  allSpaces: any[] | null = null,
  settings: KeepSettings | null = null
): UnifiedProject[] {
  const curSt = st || getState();
  const spaceList = allSpaces || spaces();
  const s = settings || getSettings();
  const snap = getActiveFrameSnapshot();
  const rawSettingsNull = settings == null;
  if (
    snap &&
    snap.core.unifiedProjects &&
    snap.core.unifiedSt === curSt &&
    snap.core.unifiedSpaces === spaceList &&
    snap.core.unifiedSettings === s &&
    snap.core.unifiedRawNull === rawSettingsNull
  ) {
    return snap.core.unifiedProjects;
  }
  const groupingMode = s.sidebarProjectGroupingMode || "repository";
  const rawProjects = getAllProjects(curSt, spaceList, settings);
  const grouped = new Map<
    string,
    UnifiedProject & { _customName?: boolean; _nameLocal?: boolean; _faviconLocal?: boolean; _iconLocal?: boolean }
  >();

  for (const p of rawProjects) {
    const isScratch = Boolean(p.isScratch || p.key === SCRATCH_PROJECT_KEY);
    const gi = isScratch ? null : lookupProjectGitInfo(curSt, p);
    const repoIdentity = !isScratch && gi?.repoIdentity ? String(gi.repoIdentity) : null;
    const remote =
      !isScratch && gi?.remoteUrl && gi?.remoteSlug
        ? {
            forge: String(gi.remoteForge || "other"),
            slug: String(gi.remoteSlug),
            url: String(gi.remoteUrl),
          }
        : null;
    const projectId = isScratch
      ? SCRATCH_PROJECT_KEY
      : groupingMode !== "separate" && repoIdentity
        ? `remote:${repoIdentity}`
        : p.key;

    const binding: UnifiedBinding = {
      bindingKey: isScratch ? SCRATCH_PROJECT_KEY : bindingPrefKey(p.machine ?? null, p.folder),
      projectKey: p.key,
      persistedKey: p.persistedKey || null,
      persisted: Boolean(p.persisted),
      machine: p.machine ?? null,
      folder: p.folder || "",
      root: p.root || p.folder || "",
      commonDir: p.commonDir || null,
      spaceIds: Array.isArray(p.spaceIds) ? [...p.spaceIds] : [],
      online: isMachineOnline(p.machine ?? null),
      isGit: Boolean(gi?.isGit || p.commonDir || gi?.commonDir),
      currentBranch: gi?.branch || null,
      dirty: Boolean(gi?.dirty),
      aheadCount: Number(gi?.aheadCount || 0),
      defaultBranch: gi?.defaultBranch || null,
    };

    const existing = grouped.get(projectId);
    const pCustomName = Boolean(p.customName && p.name);
    const pCustomColor = Boolean(p.customColor && p.color);
    const isLocalBinding = binding.machine == null;
    const aliasList = Array.isArray(p.aliasKeys) ? p.aliasKeys : [];
    if (!existing) {
      grouped.set(projectId, {
        projectId,
        name: p.name,
        color: p.color || null,
        customColor: Boolean(p.customColor),
        faviconPath: p.faviconPath || "",
        faviconMachine: p.faviconPath ? (p.machine ?? null) : null,
        faviconProjectKey: p.faviconPath ? p.key : null,
        icon: p.icon || null,
        isScratch,
        repoIdentity,
        remote,
        spaceIds: [...binding.spaceIds],
        memberKeys: Array.from(new Set([p.key, ...aliasList])),
        bindings: [binding],
        hostCount: 1,
        bindingCount: 1,
        isMultiHost: false,
        isMultiBinding: false,
        updatedAt: p.updatedAt || 0,
        createdAt: p.createdAt || 0,
        _customName: pCustomName,
        _nameLocal: isLocalBinding,
        _faviconLocal: isLocalBinding && Boolean(p.faviconPath),
        _iconLocal: isLocalBinding && Boolean(p.icon),
      });
    } else {
      existing.bindings.push(binding);
      for (const mk of [p.key, ...aliasList]) {
        if (!existing.memberKeys.includes(mk)) existing.memberKeys.push(mk);
      }
      for (const sid of binding.spaceIds) {
        if (!existing.spaceIds.includes(sid)) existing.spaceIds.push(sid);
      }
      if (!existing.remote && remote) existing.remote = remote;
      // Custom color wins over auto color; local custom color wins over remote custom color.
      if (pCustomColor && (!existing.customColor || isLocalBinding)) {
        existing.color = p.color;
        existing.customColor = true;
      } else if (!existing.color && p.color) {
        existing.color = p.color;
        existing.customColor = Boolean(p.customColor);
      }
      // Prefer local favicon when present
      if (p.faviconPath && (!existing.faviconPath || (isLocalBinding && !existing._faviconLocal))) {
        existing.faviconPath = p.faviconPath;
        existing.faviconMachine = p.machine ?? null;
        existing.faviconProjectKey = p.key;
        if (isLocalBinding) existing._faviconLocal = true;
      }
      // Prefer local custom icon when present
      if (p.icon && (!existing.icon || (isLocalBinding && !existing._iconLocal))) {
        existing.icon = p.icon;
        if (isLocalBinding) existing._iconLocal = true;
      }
      // Custom name beats inferred name; local beats remote on tie.
      if (p.name) {
        if (pCustomName && (!existing._customName || isLocalBinding)) {
          existing.name = p.name;
          existing._customName = true;
          existing._nameLocal = isLocalBinding;
        } else if (!existing._customName && isLocalBinding && !existing._nameLocal) {
          existing.name = p.name;
          existing._nameLocal = true;
        }
      }
      existing.updatedAt = Math.max(existing.updatedAt, p.updatedAt || 0);
      if (p.createdAt) {
        existing.createdAt = existing.createdAt ? Math.min(existing.createdAt, p.createdAt) : p.createdAt;
      }
    }
  }

  const out: UnifiedProject[] = [];
  for (const up of grouped.values()) {
    delete up._customName;
    delete up._nameLocal;
    delete up._faviconLocal;
    delete up._iconLocal;
    up.bindings.sort((a, b) => {
      if (a.machine == null && b.machine != null) return -1;
      if (a.machine != null && b.machine == null) return 1;
      const mCmp = String(a.machine || "").localeCompare(String(b.machine || ""));
      if (mCmp !== 0) return mCmp;
      return String(a.folder || "").localeCompare(String(b.folder || ""));
    });
    const hostSet = new Set(up.bindings.map((b) => b.machine || "local"));
    up.hostCount = hostSet.size;
    up.bindingCount = up.bindings.length;
    up.isMultiHost = up.hostCount > 1;
    up.isMultiBinding = up.bindingCount > 1;
    out.push(up);
  }

  if (snap) {
    snap.core.unifiedProjects = out;
    snap.core.unifiedSt = curSt;
    snap.core.unifiedSpaces = spaceList;
    snap.core.unifiedSettings = s;
    snap.core.unifiedRawNull = rawSettingsNull;
    snap.core.unifiedIndex = null;
  }
  return out;
}

export function findUnifiedProjectByKey(
  keyOrId: string | null | undefined,
  st: KeepState | null = null,
  allSpaces: any[] | null = null,
  settings: KeepSettings | null = null
): UnifiedProject | null {
  const q = String(keyOrId || "").trim();
  if (!q) return null;
  const all = getUnifiedProjects(st, allSpaces, settings);
  const snap = getActiveFrameSnapshot();
  if (snap && snap.core.unifiedProjects === all) {
    let idx = snap.core.unifiedIndex as Map<string, UnifiedProject> | null;
    if (!idx) {
      idx = new Map();
      const addKey = (k: string | null | undefined, up: UnifiedProject) => {
        if (k && !idx!.has(k)) idx!.set(k, up);
      };
      for (const up of all) {
        addKey(up.projectId, up);
        for (const mk of up.memberKeys) addKey(mk, up);
        for (const b of up.bindings) {
          addKey(b.bindingKey, up);
          addKey(b.projectKey, up);
          addKey(b.persistedKey, up);
        }
      }
      snap.core.unifiedIndex = idx;
    }
    return idx.get(q) || null;
  }
  return (
    all.find(
      (up) =>
        up.projectId === q ||
        up.memberKeys.includes(q) ||
        up.bindings.some((b) => b.bindingKey === q || b.projectKey === q || b.persistedKey === q)
    ) || null
  );
}

export function getDefaultOnlineBinding(
  uProj: UnifiedProject | null | undefined,
  _settings: KeepSettings | null = null
): UnifiedBinding | null {
  if (!uProj || !uProj.bindings.length) return null;
  const remKey = getRememberedProjectMachine(uProj.projectId);
  const rem = remKey ? uProj.bindings.find((b) => b.bindingKey === remKey || b.projectKey === remKey) || null : null;
  if (rem && rem.online) return rem;
  const localOnline = uProj.bindings.find((b) => b.machine == null && b.online);
  if (localOnline) return localOnline;
  const firstOnline = uProj.bindings.find((b) => b.online);
  if (firstOnline) return firstOnline;
  return rem || uProj.bindings[0];
}

export function isProjectHomeOpen(st: KeepState | null = null): boolean {
  const ui = st?.ui || getUi();
  return Boolean(ui.projectHomeKey);
}

let _projectHomeHidPanel = false;
let _homeOpenedFocusTab: string | null | undefined;

export function openProjectHome(
  keyOrId: string | null | undefined,
  opts: { bindingKey?: string | null; prevTabId?: string | null } = {}
): boolean {
  const uProj = findUnifiedProjectByKey(keyOrId);
  if (!uProj || uProj.isScratch) return false;
  const curUi = getUi();
  const prevTabId =
    opts.prevTabId !== undefined
      ? opts.prevTabId
      : !curUi.projectHomeKey
        ? focused()?.tab || curUi.projectHomePrevTabId || null
        : curUi.projectHomePrevTabId || null;
  const explicit = opts.bindingKey
    ? uProj.bindings.find((b) => b.bindingKey === opts.bindingKey || b.projectKey === opts.bindingKey) || null
    : null;
  const binding = explicit || getDefaultOnlineBinding(uProj);
  if (!curUi.projectHomeKey && isPanelOpen("panel")) {
    _projectHomeHidPanel = true;
    run("layout.hide", { id: "panel" });
  }
  _homeOpenedFocusTab = focused()?.tab || null;
  setUi({
    projectHomeKey: uProj.projectId,
    projectHomeBindingKey: binding?.bindingKey || null,
    projectHomePrevTabId: prevTabId,
  });
  if (binding?.online && uProj.bindings.length > 1) {
    setRememberedProjectMachine(uProj.projectId, binding.bindingKey);
  }
  run("layout.select", { stack: "work-content", child: "project-home" });
  try {
    run("keep-project-home.focus", {});
  } catch {}
  syncHostChrome();
  return true;
}

function workStageStackChildId(lTree?: Record<string, any> | null): "work-stage" | "active-tab" {
  const tree = lTree !== undefined ? lTree : (layout() as Record<string, any> | null);
  const wc = findLayoutNode(tree?.root || tree, "work-content");
  if (Array.isArray(wc?.children) && wc.children.some((c: any) => c?.id === "work-stage")) {
    return "work-stage";
  }
  return "active-tab";
}

/** Back to the terminal from Project home. */
function selectWorkStage(): void {
  run("layout.select", { stack: "work-content", child: workStageStackChildId() });
}

export function closeProjectHome(opts: { restorePrev?: boolean } = {}): boolean {
  const curUi = getUi();
  if (!curUi.projectHomeKey) return false;
  const prevTab = curUi.projectHomePrevTabId || null;
  _homeOpenedFocusTab = undefined;
  setUi({
    projectHomeKey: null,
    projectHomeBindingKey: null,
    projectHomePrevTabId: null,
  });
  selectWorkStage();
  if (opts.restorePrev !== false && prevTab) {
    const isLivePrev = spaces().some(
      (sp: any) => Array.isArray(sp?.tabs) && sp.tabs.some((tb: any) => tb?.id === prevTab)
    );
    if (isLivePrev && focused()?.tab !== prevTab) {
      run("tab.select", { id: prevTab });
    }
  }
  if (_projectHomeHidPanel) {
    _projectHomeHidPanel = false;
    run("layout.show", { id: "panel" });
  }
  syncHostChrome();
  return true;
}

export function normalizeTabId(tabId: string | null | undefined): string {
  const s = String(tabId || "").trim();
  if (!s) return "";
  const idx = s.indexOf("/");
  return idx > 0 ? s.slice(idx + 1) : s;
}

function termBelongsToMachine(tm: any, targetMachine: string | null): boolean {
  const addr = String(tm?.address || "").trim();
  if (!addr) return false;
  const tmSlash = addr.indexOf("/");
  const tmMachine = tmSlash > 0 ? addr.slice(0, tmSlash) : (tm.machine ?? null);
  if (targetMachine) {
    return tmMachine === targetMachine || addr.startsWith(`${targetMachine}/`);
  }
  return tmSlash <= 0 && (tm.machine == null || tm.machine === "");
}

function paneBelongsToMachine(
  p: any,
  targetMachine: string | null,
  termByAddr: Map<string, any> | null = null
): boolean {
  const pTab = String(p?.tab || "").trim();
  const pPane = String(p?.pane || p?.id || "").trim();
  const pTerm = String(p?.terminal || "").trim();
  if (targetMachine) {
    if (
      pTab.startsWith(`${targetMachine}/`) ||
      pPane.startsWith(`${targetMachine}/`) ||
      pTerm.startsWith(`${targetMachine}/`)
    ) {
      return true;
    }
    const tm = pTerm && termByAddr ? termByAddr.get(pTerm) : null;
    return Boolean(tm && termBelongsToMachine(tm, targetMachine));
  }
  return !pTab.includes("/") && !pPane.includes("/") && !pTerm.includes("/");
}

export function lookupSessionView(
  sessionsMap: Record<string, SessionView> | null | undefined,
  tabId: string | null | undefined
): SessionView | null {
  if (!sessionsMap || !tabId) return null;
  if (sessionsMap[tabId]) return sessionsMap[tabId];
  const slashIdx = tabId.indexOf("/");
  if (slashIdx > 0) {
    const reqMachine = tabId.slice(0, slashIdx);
    const norm = tabId.slice(slashIdx + 1);
    const bare = sessionsMap[norm];
    if (bare && bare.machine === reqMachine) return bare;
    for (const v of Object.values(sessionsMap)) {
      if (v && v.machine === reqMachine && normalizeTabId(v.id) === norm) return v;
    }
  }
  return null;
}

export function getSessionView(tabId: string | null | undefined, st: KeepState | null = null): SessionView | null {
  if (!tabId) return null;
  const sessions = (st || rawDomainState()).sessions;
  return lookupSessionView(sessions, tabId);
}

function escapeTitleRegexToken(token: string): string {
  return token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const GENERIC_AGENT_TOKENS = Array.from(
  new Set([
    "Thread\\s+\\d+",
    "New thread",
    "keep-dormant",
    "Terminal",
    "zsh",
    "bash",
    "sh",
    "fish",
    "tmux",
    "login",
    ...AGENT_CATALOG.flatMap((entry) => entry.title.genericTokens.map(escapeTitleRegexToken)),
  ])
);
const GENERIC_SHELL_OR_AGENT_TITLE_RE = new RegExp(`^(?:${GENERIC_AGENT_TOKENS.join("|")})$`, "i");
const USER_HOST_TITLE_RE = /^[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+(?::.*)?$/;
const HARNESS_PREFIX_TOKENS = Array.from(new Set(AGENT_CATALOG.flatMap((entry) => entry.title.prefixes)))
  .sort((a, b) => b.length - a.length)
  .map(escapeTitleRegexToken);
const HARNESS_PREFIX_RE = new RegExp(`^(?:${HARNESS_PREFIX_TOKENS.join("|")})\\s*[>:|·-]\\s*`, "i");
const SPINNER_CLASS_SOURCES: Record<string, string> = {
  braille: "\\u2800-\\u28ff",
  pua: "\\uE000-\\uF8FF\\u{F0000}-\\u{FFFFD}",
  status: "✳✶✻✽✦✧✓✔✕✖✗✘⚙●○◉◎◈◆◇⏳🔄◐◓◑◒•·▸▹*~⏸…❏",
};
const SPINNER_PREFIX_RE =
  /^(?:⚙\uFE0F|[\s\u2800-\u28ff\uE000-\uF8FF\u{F0000}-\u{FFFFD}✳✶✻✽✦✧✓✔✕✖✗✘⚙●○◉◎◈◆◇⏳🔄◐◓◑◒•·▸▹*~⏸…❏])+/u;
const WORKTREE_SLUG_TITLE_RE = /^(?:keep|t3)-(?:\d{8,}-[0-9a-f]{4,}(?:-[0-9a-f]{4,})?|[a-z0-9]{6,})$/i;
const AGENT_TITLE_ENTRY_BY_ID = new Map(AGENT_CATALOG.map((entry) => [entry.id, entry.title]));
const AGENT_SPINNER_RE_CACHE = new Map<string, RegExp>();

function spinnerRegexForAgent(agentId?: string | null): RegExp {
  const key = String(agentId || "");
  if (!key) return SPINNER_PREFIX_RE;
  const cached = AGENT_SPINNER_RE_CACHE.get(key);
  if (cached) return cached;
  const spec = AGENT_TITLE_ENTRY_BY_ID.get(key);
  if (!spec || !Array.isArray(spec.spinnerClasses) || spec.spinnerClasses.length === 0) {
    return SPINNER_PREFIX_RE;
  }
  const chars = spec.spinnerClasses.map((cls) => SPINNER_CLASS_SOURCES[cls] || "").join("");
  const re = new RegExp(`^(?:⚙\\uFE0F|[\\s${chars}])+`, "u");
  AGENT_SPINNER_RE_CACHE.set(key, re);
  return re;
}

function isConfigurableSpinnerToken(tok: string): boolean {
  if (!tok) return false;
  const cps = [...tok];
  if (cps.length > 2) return false;
  return !/[\p{L}\p{N}]/u.test(tok);
}

function stripOptionalConfigurableSpinner(s: string): string {
  const trimmed = s.trimStart();
  const m = /^(\S+)\s+([\s\S]+)$/.exec(trimmed);
  if (m && isConfigurableSpinnerToken(m[1])) {
    return m[2].trimStart();
  }
  return trimmed;
}

function stripAgentMarks(s: string, agentId?: string | null): string {
  const entries =
    agentId && AGENT_TITLE_ENTRY_BY_ID.has(agentId)
      ? [AGENT_TITLE_ENTRY_BY_ID.get(agentId)!]
      : AGENT_CATALOG.map((e) => e.title);
  for (const spec of entries) {
    for (const mark of spec.marks || []) {
      if (!mark || !s.startsWith(mark)) continue;
      const rest = s.slice(mark.length);
      if (!rest) return "";
      if (/^\s/.test(rest)) {
        const trimmed = rest.trimStart();
        if (spec.configurableSpinner) {
          return stripOptionalConfigurableSpinner(trimmed);
        }
        if (/^[>:|·-]\s/.test(trimmed)) {
          return trimmed.slice(1).trim();
        }
        return trimmed;
      }
      if (/^[>:|·-]/.test(rest)) {
        const afterSep = rest.slice(1).trim();
        return spec.configurableSpinner ? stripOptionalConfigurableSpinner(afterSep) : afterSep;
      }
    }
  }
  return s;
}

function stripTitleNoiseForAgent(raw: string | null | undefined, agentId?: string | null): string {
  let s = String(raw || "")
    .replace(/[\r\n\t]+/g, " ")
    .trim();
  if (!s) return "";
  const spinRe = spinnerRegexForAgent(agentId);
  for (let i = 0; i < 4; i++) {
    let next = s.replace(spinRe, "").trim();
    next = stripAgentMarks(next, agentId);
    next = next.replace(spinRe, "").trim();
    next = next.replace(HARNESS_PREFIX_RE, "").trim();
    if (next === s) break;
    s = next;
  }
  return s.replace(spinRe, "").trim();
}

export function getAgentTitlePriority(
  agentId: string | null | undefined
): "osc-over-transcript" | "transcript-over-osc" {
  const spec = agentId ? AGENT_TITLE_ENTRY_BY_ID.get(agentId) : null;
  return spec?.priority === "transcript-over-osc" ? "transcript-over-osc" : "osc-over-transcript";
}

const TITLE_CACHE_SIG_MAX = 512;
const _titleCacheSigMemo = new Map<string, string>();

/**
 * Normalizes terminal/agent titles using the per-agent SSOT rules from `protocol/agents.json`
 * (including configurable spinners after marks like `π` for `omp`/`pi`) so cache signatures stay
 * stable across 8-30Hz spinner ticks while invalidating immediately on semantic title changes.
 */
export function normalizeTitleForCacheSig(raw: string | null | undefined, agentId?: string | null): string {
  const key = `${agentId || ""}\0${raw || ""}`;
  const hit = _titleCacheSigMemo.get(key);
  if (hit !== undefined) return hit;
  const normalized = stripTitleNoiseForAgent(raw, agentId).replace(/\s+/g, " ").trim();
  if (_titleCacheSigMemo.size >= TITLE_CACHE_SIG_MAX) _titleCacheSigMemo.clear();
  _titleCacheSigMemo.set(key, normalized);
  return normalized;
}

function folderLeafName(p: string | null | undefined): string {
  const norm = normalizeFolderPath(p || "").replace(/\/+$/, "");
  if (!norm) return "";
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

export function cleanHarnessTitle(
  raw: string | null | undefined,
  { cwd = "", spaceFolder = "", agentId = null }: { cwd?: string; spaceFolder?: string; agentId?: string | null } = {}
): string {
  const s = stripTitleNoiseForAgent(raw, agentId);
  if (!s || /^\d+$/.test(s)) return "";
  if (GENERIC_SHELL_OR_AGENT_TITLE_RE.test(s) || USER_HOST_TITLE_RE.test(s) || WORKTREE_SLUG_TITLE_RE.test(s))
    return "";
  if (/^(?:~|\/)[^\s]*$/.test(s)) return "";
  const cwdLeaf = folderLeafName(cwd);
  const spaceLeaf = folderLeafName(spaceFolder);
  if ((cwdLeaf && s === cwdLeaf) || (spaceLeaf && s === spaceLeaf)) return "";
  return [...s].length > 84 ? `${codePointSlice(s, 0, 83)}…` : s;
}

function isAutoTabPlaceholder(tabName: string | null | undefined, spaceName = ""): boolean {
  const n = String(tabName || "").trim();
  if (!n) return true;
  if (
    /^\d+$/.test(n) ||
    /^(?:tab\s+\d+|Thread\s+\d+|New thread|keep-dormant)$/i.test(n) ||
    WORKTREE_SLUG_TITLE_RE.test(n)
  )
    return true;
  if (SPINNER_PREFIX_RE.test(n)) return true;
  if (spaceName && n === String(spaceName).trim()) return true;
  return false;
}

export function extractSessionTitleFromPane(
  panesOfTab: any[] = [],
  agentMap: Map<string, any> | null = null,
  { cwd = "", spaceFolder = "" }: { cwd?: string; spaceFolder?: string } = {},
  termMap: Map<string, any> | null = null
): string {
  for (const p of panesOfTab || []) {
    if (!p || p.mod || !p.terminal) continue;
    const effOpts = { cwd: p.cwd || cwd, spaceFolder };
    const ag = p.terminal && agentMap ? agentMap.get(p.terminal) : null;
    const tm = p.terminal && termMap ? termMap.get(p.terminal) : null;
    const termLeaf = String(p.terminal || "")
      .split("/")
      .pop();
    const cleanNonTerminalTitle = (raw: unknown): string => {
      const trimmed = String(raw || "").trim();
      if (
        !trimmed ||
        trimmed === p.terminal ||
        (Boolean(termLeaf) && trimmed === termLeaf) ||
        (tm?.address && trimmed === tm.address) ||
        (ag?.terminal && trimmed === ag.terminal)
      ) {
        return "";
      }
      return cleanHarnessTitle(trimmed, effOpts);
    };
    const agTitle = cleanNonTerminalTitle(ag?.title);
    if (agTitle) return agTitle;
    const tmTitle = tm ? cleanNonTerminalTitle(tm.agent_title || tm.report?.title || tm.title) : "";
    if (tmTitle) return tmTitle;
    const paneTitle = cleanNonTerminalTitle(p.title);
    if (paneTitle) return paneTitle;
  }
  return "";
}

function extractTitleFromJsonlLines(lines: string[]): string {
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
        const title = cleanHarnessTitle(obj.title);
        if (title) custom = title;
      }
      if (obj.summary && typeof obj.summary === "string") {
        const sm = cleanHarnessTitle(obj.summary);
        if (sm) custom = sm;
      }
      if (!firstUser && obj.type === "user") {
        const content = obj.message?.content ?? obj.content;
        const txt =
          typeof content === "string"
            ? content
            : Array.isArray(content)
              ? content.map((b: any) => b?.text || "").join(" ")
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

export async function readSessionJsonlTitle(
  agentKind: string | null | undefined,
  transcriptFile: string | null | undefined,
  machine: string | null = null
): Promise<string> {
  if (!transcriptFile || agentKind === "shell") return "";
  try {
    let raw = "";
    if (!machine) {
      const txt = await fs.readFile(transcriptFile, "utf8");
      raw = txt.slice(-65536);
    } else {
      const r = await exec("sh", ["-c", 'tail -n 60 -- "$1" 2>/dev/null', "sh", transcriptFile], {
        on: machine,
        timeout: 3500,
      } as any).catch(() => null);
      if (r?.code === 0) raw = r.stdout || "";
    }
    if (!raw) return "";
    return extractTitleFromJsonlLines(raw.split("\n"));
  } catch {
    return "";
  }
}

export function resetAutoTitle(tabId: string | null | undefined): SessionView | null {
  if (!tabId) return null;
  const existing = lookupSessionView(getState().sessions, tabId);
  const metaKey = existing?.id || tabId;
  const sp = spaces().find((x) => x.tabs?.some((tb) => tb.id === tabId));
  const tab = sp?.tabs?.find((tb) => tb.id === tabId);
  const tabPanes = panes().filter((p) => p.tab === tabId);
  const agentMap = new Map(agents().map((a) => [a.address, a]));
  const liveTitle = extractSessionTitleFromPane(tabPanes, agentMap, {
    cwd: sp?.folder || "",
    spaceFolder: sp?.folder || "",
  });
  const tabNameUsable = tab?.name && !isAutoTabPlaceholder(tab.name, sp?.name);
  const cleanTitleFallback =
    liveTitle ||
    existing?.jsonlTitle ||
    (sp?.name && sp.name !== "No project" ? sp.name : null) ||
    (tabNameUsable ? tab.name : `Thread ${(tab as any)?.index || 1}`);
  const machine = getTabMachine(metaKey);
  if (!isDaemonConnected()) {
    run("tab.rename", { id: tabId, name: "" });
  }
  enqueueDaemonMutation({
    method: "session.rename",
    params: {
      ...toRpcTargetParams(resolveDaemonTarget(machine)),
      tab_id: wireTabIdForMachine(metaKey, machine),
      title: null,
    },
    threadKey: metaKey,
    intent: { kind: "rename", title: null },
    dedupeKey: `rename:${metaKey}`,
    patch: {
      titleSource: "auto",
      lastSeenTabName: tab?.name || "",
      title: cleanTitleFallback,
    },
  });
  showToast(t("toast.titleAutoRestored"));
  return lookupSessionView(getState().sessions, metaKey);
}

export async function renameThread(
  tabId: string | null | undefined,
  rawTitle: string | null | undefined
): Promise<SessionView | null> {
  if (!tabId) return null;
  const clean = String(rawTitle || "").trim();
  if (!clean) {
    return resetAutoTitle(tabId);
  }
  const existing = lookupSessionView(getState().sessions, tabId);
  const metaKey = existing?.id || tabId;
  const sp = spaces().find((x) => x.tabs?.some((tb) => tb.id === tabId));
  const title =
    cleanHarnessTitle(clean, { cwd: sp?.folder || "", spaceFolder: sp?.folder || "" }) || codePointSlice(clean, 0, 84);
  const machine = getTabMachine(metaKey);
  if (!isDaemonConnected()) {
    run("tab.rename", { id: tabId, name: title });
  }
  enqueueDaemonMutation({
    method: "session.rename",
    params: {
      ...toRpcTargetParams(resolveDaemonTarget(machine)),
      tab_id: wireTabIdForMachine(metaKey, machine),
      title,
    },
    threadKey: metaKey,
    intent: { kind: "rename", title },
    dedupeKey: `rename:${metaKey}`,
    patch: {
      titleSource: "manual",
      lastSeenTabName: title,
      title,
    },
  });
  showToast(t("toast.threadRenamed", { title }));
  return lookupSessionView(getState().sessions, metaKey);
}

export function resolveSubtabChildren(
  tabId: string | null | undefined,
  st: KeepState | null = null,
  panesArg: any[] | null = null,
  termsArg: any[] | null = null
): any[] {
  const sTabId = String(tabId || "").trim();
  if (!sTabId) return [];
  const slashIdx = sTabId.indexOf("/");
  const tabMachine = slashIdx > 0 ? sTabId.slice(0, slashIdx) : null;
  const normTab = normalizeTabId(sTabId);

  const allPanes = Array.isArray(panesArg) ? panesArg : typeof panes === "function" ? panes() : [];
  const allTerms = Array.isArray(termsArg) ? termsArg : typeof terminals === "function" ? terminals() : [];
  const termByAddr = new Map<string, any>();
  for (const tm of allTerms) {
    if (tm?.address) termByAddr.set(tm.address, tm);
  }

  const out: any[] = [];
  const seen = new Set<string>();
  const view = getSessionView(sTabId, st);
  const rawItems: any[] = Array.isArray(view?.children?.items) ? view.children.items : [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== "object") continue;
    if (raw.termState === "finished") continue;
    const address = String(raw.address || "").trim();
    if (!address || seen.has(address)) continue;
    if (termByAddr.get(address)?.state === "finished") continue;
    seen.add(address);
    out.push(raw);
  }

  // Fallback: discover live child terminals spawned from this tab's pane chain when liveViews omits/delays them.
  const paneTermByAddr = new Map<string, any>();
  for (const p of allPanes) {
    if (p?.terminal) paneTermByAddr.set(p.terminal, p);
  }

  const exactTabPanes = allPanes.filter((p) => p && p.tab === sTabId);
  const tabPanes =
    exactTabPanes.length > 0
      ? exactTabPanes
      : allPanes.filter(
          (p) => p && normalizeTabId(p.tab) === normTab && paneBelongsToMachine(p, tabMachine, termByAddr)
        );
  if (tabPanes.length === 0) return out;

  const tabPaneTerms = new Set<string>(tabPanes.map((p) => p.terminal).filter(Boolean));
  const parentCwd = String(tabPanes.find((p) => p?.cwd)?.cwd || "").trim();
  const normParentCwd = normalizeFolderPath(parentCwd).replace(/\/+$/, "");

  const belongsToTab = (tm: any): boolean => {
    const addr = String(tm?.address || "").trim();
    if (!addr || tm.state === "finished") return false;
    if (paneTermByAddr.has(addr)) return false;
    if (!termBelongsToMachine(tm, tabMachine)) return false;
    let cur = String(tm.parent || tm.root || "").trim();
    if (!cur) return false;
    const visited = new Set<string>();
    for (let depth = 0; depth < 16 && cur; depth++) {
      if (tabMachine && !cur.includes("/")) cur = `${tabMachine}/${cur}`;
      if (visited.has(cur)) return false;
      visited.add(cur);
      const bareCur = tabMachine && cur.startsWith(`${tabMachine}/`) ? cur.slice(tabMachine.length + 1) : cur;
      if (tabPaneTerms.has(cur) || (tabMachine && tabPaneTerms.has(bareCur))) return true;
      if (paneTermByAddr.has(cur)) return false;
      const scopedParent = termByAddr.get(cur) || null;
      const bareParent = tabMachine ? termByAddr.get(bareCur) || null : null;
      const parentTerm =
        scopedParent && termBelongsToMachine(scopedParent, tabMachine)
          ? scopedParent
          : bareParent && termBelongsToMachine(bareParent, tabMachine)
            ? bareParent
            : null;
      if (!parentTerm) return false;
      const next = String(parentTerm.parent || parentTerm.root || "").trim();
      if (!next) {
        const tabLbl = String(parentTerm.labels?.["herdr.tab"] || "").trim();
        if (tabLbl) {
          return tabMachine ? tabLbl === normTab || tabLbl === sTabId : tabLbl === sTabId;
        }
        return false;
      }
      cur = next;
    }
    return false;
  };

  for (const tm of allTerms) {
    if (!belongsToTab(tm)) continue;
    const rawAddr = String(tm.address || "").trim();
    const address = tabMachine && !rawAddr.includes("/") ? remoteScopedTabKey(tabMachine, rawAddr) : rawAddr;
    if (seen.has(address)) continue;
    seen.add(address);
    const wireAddress =
      tabMachine && address.startsWith(`${tabMachine}/`) ? address.slice(tabMachine.length + 1) : rawAddr;
    const tProg = readProgramMeta(tm.program);
    const agent =
      detectAgentKind(tm.report?.app) ||
      detectAgentKind(tProg.agent ? tProg.name || tProg.key : "") ||
      detectAgentKind(tm.labels?.["keep.agent"]) ||
      detectAgentKind(tm.agent) ||
      detectAgentKind(tProg.name || tProg.key) ||
      "shell";
    const explicitName = String(tm.name || "").trim();
    const labelName = String(tm.labels?.name || "").trim();
    const cleanedTitle = cleanHarnessTitle(tm.title, { cwd: tm.cwd || "" });
    const cleanedAgentTitle = cleanHarnessTitle(tm.agent_title || tm.report?.title, { cwd: tm.cwd || "" });
    const name =
      explicitName ||
      cleanedTitle ||
      cleanedAgentTitle ||
      labelName ||
      (agent !== "shell" ? agent : "") ||
      tProg.name ||
      wireAddress.slice(0, 8);
    const rawSt = typeof tm.status === "object" && tm.status !== null ? tm.status.state : tm.status;
    const sk = terminalStatusKind(tm);
    const status =
      rawSt === "error"
        ? "failed"
        : rawSt === "blocked"
          ? sk === "question" || sk === "awaiting_input"
            ? "awaiting_input"
            : sk === "plan" || sk === "plan_ready"
              ? "plan_ready"
              : "pending_approval"
          : rawSt === "working"
            ? "working"
            : rawSt === "done"
              ? "completed"
              : "idle";
    const cwd = String(tm.cwd || "").trim();
    const normChildCwd = normalizeFolderPath(cwd).replace(/\/+$/, "");
    const inNestedWorktree =
      Boolean(normChildCwd && normParentCwd) &&
      (normChildCwd.startsWith(`${normParentCwd}/.worktrees/`) ||
        normChildCwd.startsWith(`${normParentCwd}/.claude/worktrees/`));
    const sameOrDesc =
      !inNestedWorktree &&
      Boolean(normChildCwd && normParentCwd) &&
      (normChildCwd === normParentCwd || normChildCwd.startsWith(`${normParentCwd}/`));
    const isCrossWorktree = Boolean(normChildCwd && normParentCwd && !sameOrDesc);
    out.push({
      address,
      wireAddress,
      parent: tm.parent || tm.root || null,
      rootTabId: sTabId,
      name,
      agent,
      cwd,
      branch: tm.branch || tm.labels?.["git.branch"] || null,
      machine: tabMachine ?? tm.machine ?? null,
      status,
      termState: tm.state || "running",
      isCrossProject: false,
      isCrossWorktree,
      isDetached: false,
    });
  }
  return out;
}

export function resolveFocusedTab(
  fArg: Record<string, any> | null = null,
  spacesArg: any[] | null = null
): { space: any | null; tab: any | null; tabId: string | null } {
  const f = fArg || (typeof focused === "function" ? (focused() as Record<string, any> | null) : null);
  const allSpaces = Array.isArray(spacesArg) ? spacesArg : typeof spaces === "function" ? spaces() : [];
  const focusSpace = f?.space ? allSpaces.find((x) => x.id === f.space) || null : null;
  const spaceTabs = Array.isArray(focusSpace?.tabs) ? focusSpace.tabs : [];
  const activeSpace =
    focusSpace ||
    allSpaces.find((x) => x.tabs?.some((tb: any) => tb.id === f?.tab)) ||
    allSpaces.find((x) => x.active) ||
    null;
  const normFocusTab = f?.tab ? normalizeTabId(f.tab) : "";
  let tab = f?.tab ? spaceTabs.find((tb: any) => tb.id === f.tab) || null : null;
  if (!tab && f?.tab && focusSpace && !String(f.tab).includes("/")) {
    tab = spaceTabs.find((tb: any) => normalizeTabId(tb.id) === normFocusTab) || null;
  }
  if (!tab && f?.tab) {
    tab = allSpaces.flatMap((x) => x.tabs || []).find((tb: any) => tb.id === f.tab) || null;
  }
  if (!tab && activeSpace) {
    tab = activeSpace.tabs?.find((tb: any) => tb.active) || null;
  }
  const tabId = tab?.id || f?.tab || null;
  return { space: activeSpace, tab, tabId };
}

export function resolveShownTerminalContext(
  fArg: Record<string, any> | null = null,
  stArg: KeepState | null = null
): {
  address: string;
  tabId: string;
  paneId: string | null;
  cwd: string | null;
  branch: string | null;
  machine: string | null;
  term: any;
  child: any;
} | null {
  const f = fArg || (typeof focused === "function" ? (focused() as Record<string, any> | null) : null);
  const { tabId } = resolveFocusedTab(f);
  if (!tabId) return null;
  const shownAddr = typeof f?.shown === "string" && f.shown ? f.shown : null;
  if (!shownAddr) return null;
  const term = (typeof terminals === "function" ? terminals() : []).find((t) => t.address === shownAddr) || null;
  const children: ChildAgentView[] = resolveSubtabChildren(tabId, stArg);
  const child = children.find((c) => c.address === shownAddr) || null;
  const cwd = child?.cwd || term?.cwd || null;
  const branch = child?.branch || term?.branch || null;
  const slash = shownAddr.indexOf("/");
  const machine = child
    ? (child.machine ?? null)
    : (term?.machine ?? (slash > 0 ? shownAddr.slice(0, slash) : getTabMachine(tabId)));
  return { address: shownAddr, tabId, paneId: f?.pane || null, cwd, branch, machine, term, child };
}

/**
 * The child that `address` names: its address here, or else the one its thread's daemon uses. The
 * exact match comes first, as a child on this machine can have the bare id of one on the thread's.
 * The key of an unresolved child still finds it after its machine became known.
 */
function findSubtabChild(tabId: string, address: string): ChildAgentRef {
  const children: ChildAgentView[] = resolveSubtabChildren(tabId);
  const wireAddress = childWireAddress(null, address, resolveChildRpcTarget(tabId).machine);
  return (
    children.find((c) => c.address === address) ||
    children.find((c) => c.wireAddress === address || (isUnresolvedChildKey(address) && c.wireAddress === wireAddress))
  );
}

export function showSubAgent(tabId: string | null | undefined, terminalAddress: string | null = null): boolean {
  const sTabId = String(tabId || "").trim();
  if (!sTabId) return false;
  const slashIdx = sTabId.indexOf("/");
  const tabMachine = slashIdx > 0 ? sTabId.slice(0, slashIdx) : null;
  const normTab = normalizeTabId(sTabId);
  const f = typeof focused === "function" ? (focused() as Record<string, any> | null) : null;
  const allPanes = (typeof panes === "function" ? panes() : []) as Array<Record<string, any>>;
  const allSpaces = (typeof spaces === "function" ? spaces() : []) as Array<Record<string, any>>;
  const allTerms = (typeof terminals === "function" ? terminals() : []) as Array<Record<string, any>>;
  const termByAddr = new Map<string, any>();
  for (const tm of allTerms) {
    if (tm?.address) termByAddr.set(tm.address, tm);
  }
  const ctx = resolveTabContext(sTabId, { exactFirst: true, machine: tabMachine });
  let candidatePanes = ctx.panes.filter((p) => paneBelongsToMachine(p, tabMachine, termByAddr));
  if (candidatePanes.length === 0) {
    const resolvedFocus = resolveFocusedTab(f, allSpaces);
    const activeTab = resolvedFocus.tab;
    const focusSpaceMachine = (resolvedFocus.space as any)?.machine ?? null;
    const fallbackTabId =
      activeTab &&
      (tabMachine
        ? focusSpaceMachine === tabMachine || String(activeTab.id || "").startsWith(`${tabMachine}/`)
        : !focusSpaceMachine) &&
      (activeTab.id === sTabId || normalizeTabId(activeTab.id) === normTab)
        ? activeTab.id
        : sTabId;
    const exactPanes = allPanes.filter(
      (p) => p && (p.tab === sTabId || p.tab === fallbackTabId) && paneBelongsToMachine(p, tabMachine, termByAddr)
    );
    candidatePanes =
      exactPanes.length > 0
        ? exactPanes
        : allPanes.filter(
            (p) => p && normalizeTabId(p.tab) === normTab && paneBelongsToMachine(p, tabMachine, termByAddr)
          );
  }
  const exactTabPanes = candidatePanes.filter((p) => p.tab === sTabId || (ctx.tab?.id && p.tab === ctx.tab.id));
  const pool = exactTabPanes.length > 0 ? exactTabPanes : candidatePanes;
  const targetPane =
    pool.find((p) => f?.pane && (p.pane || p.id) === f.pane) ||
    pool.find((p) => p.focused && p.terminal) ||
    pool.find((p) => p.terminal) ||
    pool[0];
  let focusedPaneAllowed = false;
  if (f?.pane && f?.tab) {
    const fPaneObj = allPanes.find((p) => p && (p.pane || p.id) === f.pane) || null;
    const focusedTabOk =
      f.tab === sTabId ||
      (normalizeTabId(f.tab) === normTab &&
        (tabMachine
          ? String(f.tab).startsWith(`${tabMachine}/`) ||
            (!String(f.tab).includes("/") && (!f.space || String(f.space).startsWith(`${tabMachine}/`)))
          : !String(f.tab).includes("/")));
    if (focusedTabOk) {
      if (tabMachine) {
        focusedPaneAllowed =
          String(f.pane).startsWith(`${tabMachine}/`) ||
          Boolean(fPaneObj && paneBelongsToMachine(fPaneObj, tabMachine, termByAddr));
      } else {
        focusedPaneAllowed =
          !String(f.pane).includes("/") && (!fPaneObj || paneBelongsToMachine(fPaneObj, null, termByAddr));
      }
    }
  }
  const paneId = targetPane?.pane || targetPane?.id || (focusedPaneAllowed ? f?.pane : null);
  if (!paneId) return false;
  if (terminalAddress) {
    const rawAddr = String(terminalAddress).trim();
    if (!rawAddr) return false;
    const child = findSubtabChild(sTabId, rawAddr);
    const resolvedAddr = child?.address ?? remoteScopedTabKey(tabMachine, rawAddr);
    if (isUnresolvedChildKey(resolvedAddr)) {
      showToast(t("common.unresolvedMachineHint"));
      return false;
    }
    if (
      child?.wireAddress === resolvedAddr &&
      resolvedAddr.includes("/") &&
      !terminals().some((term) => term.address === resolvedAddr)
    ) {
      return false;
    }
    run("terminal.show", { terminal: resolvedAddr, pane: paneId });
  } else {
    run("terminal.show", { pane: paneId });
  }
  return true;
}

function buildOfflineSyntheticSessionView(
  tab: any,
  space: any,
  panesOfTab: any[],
  termMap: Map<string, any>,
  agentMap: Map<string, any> | null
): SessionView {
  const { status: hostStatus, agentKind, since } = pickHighestStatus(panesOfTab, termMap, agentMap, tab);
  const effActivity = normalizeRawHostStatus(hostStatus, null);
  const hasLiveTermPane = panesOfTab.some((p) => p.terminal && termMap?.get(p.terminal)?.state !== "finished");
  const hasDormantPane = panesOfTab.some((p) => p.mod === "keep-dormant" || p.mod === "t3-dormant");
  const isUnloaded = !hasLiveTermPane && hasDormantPane;
  const shelf: SessionShelf = tab?.settled ? "settled" : "active";
  const primaryAttention: SessionAttention | null =
    shelf === "active" &&
    (effActivity === "pending_approval" ||
      effActivity === "awaiting_input" ||
      effActivity === "failed" ||
      effActivity === "plan_ready")
      ? {
          kind: effActivity,
          source: "self",
          urgencyRank: ATTENTION_URGENCY_RANKS[effActivity] ?? 0,
          elevatesInActive: true,
          sinceMs: since ?? null,
        }
      : null;
  return {
    id: tab?.id || "",
    spaceId: space?.id || "",
    machine: space?.machine ?? null,
    revision: 0,
    liveEpoch: 0,
    title: String(tab?.name || ""),
    titleSource: "auto",
    jsonlTitle: "",
    shelf,
    residency: isUnloaded ? "unloaded" : "live",
    pinnedAt: null,
    settledAt: tab?.settled ? 0 : null,
    settledReason: null,
    settledWhileWorking: false,
    snoozedAt: null,
    snoozedUntil: null,
    archivedAt: null,
    unloadedAt: null,
    snapshot: null,
    ownActivity: effActivity,
    effectiveActivity: effActivity,
    isWorkingEffective: effActivity === "working",
    hasBusyPane: isBusyActivity(effActivity),
    statusKind: null,
    statusMsg: null,
    statusProgress: null,
    workingSince: tab?.working_since || (effActivity === "working" ? (since ?? null) : null),
    workingLeftAt: null,
    awaitingChildrenSince: null,
    wake: null,
    unread: false,
    seenTurn: 0,
    lastTurn: 0,
    turnStarts: 0,
    primaryAttention,
    lastKnownAgent: agentKind || null,
    liveAgent: agentKind || null,
    transcriptId: null,
    transcriptFile: null,
    agentStartedAtMs: null,
    createdAt: 0,
    updatedAt: 0,
    lastActivityAt: 0,
    children: EMPTY_CHILDREN_ROLLUP,
    recentFailedChildren: [],
    detachedFromTab: null,
    detachedTerminal: null,
    guards: EMPTY_SESSION_GUARDS,
    trackedPrs: null,
  };
}

export function isSessionAwaitingChildren(session: SessionView | null | undefined): boolean {
  return Boolean(session && session.awaitingChildrenSince != null && session.isWorkingEffective);
}

export function canSessionAwaitChildren(session: SessionView | null | undefined): boolean {
  if (!session) return false;
  const ownActivity = session.ownActivity || "idle";
  const isUnloaded = session.residency === "unloaded";
  const isWorkingNow = Boolean(session.isWorkingEffective);
  const shelf = session.shelf || "active";
  return Boolean(
    shelf === "active" &&
      !isUnloaded &&
      !isWorkingNow &&
      !isBusyActivity(ownActivity) &&
      ownActivity !== "failed" &&
      session.workingLeftAt == null &&
      (session.children?.working || 0) > 0 &&
      (session.children?.attention || 0) === 0 &&
      (session.children?.failed || 0) === 0 &&
      (session.recentFailedChildren?.length || 0) === 0
  );
}

/** Machine, cwd and the git/PR cache entries a resolved row reads. */
function resolveSessionLocation(
  space: { machine?: string | null; folder?: string | null } | null | undefined,
  session: SessionView,
  panesOfTab: Array<{ cwd?: string | null; branch?: string | null }>,
  st: KeepState
) {
  const machine = space?.machine ?? session.machine ?? session.snapshot?.machine ?? null;
  const leadPane = panesOfTab[0] || null;
  const cwd = session.snapshot?.cwd || leadPane?.cwd || space?.folder || "";
  const gitInfo =
    st.gitCache?.[locKey(machine, cwd)] ||
    st.gitCache?.[locKey(machine, space?.folder)] ||
    st.gitCache?.[cwd] ||
    st.gitCache?.[space?.folder || ""] ||
    null;
  const branch = session.snapshot?.branch || leadPane?.branch || gitInfo?.branch || null;
  const pr = branch
    ? st.prCache?.[prCacheKey(machine, gitInfo?.root || cwd, branch)] ||
      st.prCache?.[`${gitInfo?.root || cwd}:${branch}`] ||
      null
    : null;
  return { machine, cwd, gitInfo, branch, pr };
}

interface SessionRowMemoEntry {
  key: string;
  item: ResolvedSession;
}

/**
 * Per-view memo of resolved rows. A row is recomputed only when its own inputs (tab, space,
 * panes with their terminals and agents, session view, git/PR entries) change; `epoch` covers
 * the inputs every row shares (settings, locale, palette, homes).
 */
export interface SessionRowMemo {
  epoch: string;
  rows: Map<string, SessionRowMemoEntry>;
  next: Map<string, SessionRowMemoEntry>;
  spaceJson: Map<unknown, string>;
  termJson: Map<string, string>;
  /** Session views keep their identity while `keep.state` is unchanged. */
  sessionJson: WeakMap<object, string>;
}

export function createSessionRowMemo(): SessionRowMemo {
  return {
    epoch: "",
    rows: new Map(),
    next: new Map(),
    spaceJson: new Map(),
    termJson: new Map(),
    sessionJson: new WeakMap(),
  };
}

export function beginSessionRowPass(memo: SessionRowMemo, epoch: string): void {
  if (memo.epoch !== epoch) {
    memo.epoch = epoch;
    memo.rows.clear();
  }
  memo.next = new Map();
  memo.spaceJson.clear();
  memo.termJson.clear();
}

/** Drops rows for tabs that were not resolved in this pass. */
export function endSessionRowPass(memo: SessionRowMemo): void {
  memo.rows = memo.next;
  memo.next = new Map();
}

export function resolveSessionViewMemo(
  memo: SessionRowMemo,
  ...args: Parameters<typeof resolveSessionView>
): ResolvedSession {
  const [tab, space, sessionArg, settings, st, panesOfTab, termMap, agentMap, cArg] = args;
  const session =
    sessionArg ||
    lookupSessionView(st.sessions, tab?.id) ||
    buildOfflineSyntheticSessionView(tab, space, panesOfTab, termMap, agentMap ?? null);
  const { gitInfo, pr } = resolveSessionLocation(space, session, panesOfTab, st);
  let spaceJson = memo.spaceJson.get(space);
  if (spaceJson === undefined) {
    spaceJson = JSON.stringify(space ?? null, (k, v) => (k === "tabs" ? undefined : v));
    memo.spaceJson.set(space, spaceJson);
  }
  let panesJson = "";
  for (const p of panesOfTab) {
    panesJson += JSON.stringify(p);
    const addr = p?.terminal;
    if (!addr) continue;
    let tj = memo.termJson.get(addr);
    if (tj === undefined) {
      tj = JSON.stringify([termMap?.get(addr) ?? null, agentMap?.get(addr) ?? null]);
      memo.termJson.set(addr, tj);
    }
    panesJson += tj;
  }
  let sessionJson = memo.sessionJson.get(session);
  if (sessionJson === undefined) {
    sessionJson = JSON.stringify(session);
    memo.sessionJson.set(session, sessionJson);
  }
  const key = [
    JSON.stringify(tab ?? null),
    spaceJson,
    panesJson,
    sessionJson,
    JSON.stringify(gitInfo),
    JSON.stringify(pr),
  ].join("\u0001");
  const id = String(tab?.id || session.id || "");
  const hit = memo.rows.get(id);
  if (hit && hit.key === key) {
    memo.next.set(id, hit);
    return hit.item;
  }
  const item = resolveSessionView(tab, space, session, settings, st, panesOfTab, termMap, agentMap, cArg);
  memo.next.set(id, { key, item });
  return item;
}

export function resolveSessionView(
  tab: any,
  space: any,
  sessionArg: SessionView | null | undefined,
  settings: KeepSettings,
  st: KeepState,
  panesOfTab: any[],
  termMap: Map<string, any>,
  agentMap: Map<string, any> | null = null,
  cArg: ThemePalette | null = null
): ResolvedSession {
  const c = cArg || C();
  const session =
    sessionArg ||
    lookupSessionView(st.sessions, tab?.id) ||
    buildOfflineSyntheticSessionView(tab, space, panesOfTab, termMap, agentMap);

  const isUnloaded = session.residency === "unloaded";
  const ownActivity = session.ownActivity || "idle";
  const effectiveActivity = session.effectiveActivity || ownActivity;
  const isWorkingNow = Boolean(session.isWorkingEffective);
  const isOwnBlocked = ownActivity === "pending_approval" || ownActivity === "awaiting_input";
  const isBlocked = effectiveActivity === "pending_approval" || effectiveActivity === "awaiting_input";
  const shelf = session.shelf || "active";
  const pinned = shelf === "pinned";
  const settled = shelf === "settled";
  const archived = shelf === "archived";
  const snoozedActive = shelf === "snoozed";
  const sidebarShelf =
    shelf === "active" && !settings.boringSidebarEnabled && settings.sidebarWorkingShelfEnabled && isWorkingNow
      ? "working"
      : shelf;
  const unread = Boolean(session.unread);

  const snapValidAgent = session.snapshot?.agent && session.snapshot.agent !== "shell" ? session.snapshot.agent : null;
  const liveValidAgent = session.liveAgent && session.liveAgent !== "shell" ? session.liveAgent : null;
  const storedValidAgent = session.lastKnownAgent && session.lastKnownAgent !== "shell" ? session.lastKnownAgent : null;
  const { agentKind: hostAgent, since: hostStatusSince } = pickHighestStatus(panesOfTab, termMap, agentMap, tab);
  const hostValidAgent = hostAgent && hostAgent !== "shell" ? hostAgent : null;
  const progMeta = readProgramMeta(panesOfTab[0]?.program);
  const progAgent = progMeta.agent ? detectAgentKind(progMeta.name || progMeta.key) : progMeta.shell ? "shell" : null;
  const agentKind = isUnloaded
    ? snapValidAgent ||
      storedValidAgent ||
      liveValidAgent ||
      hostValidAgent ||
      progAgent ||
      session.snapshot?.agent ||
      session.lastKnownAgent ||
      "shell"
    : liveValidAgent ||
      hostValidAgent ||
      (hostAgent === "shell"
        ? "shell"
        : progAgent ||
          snapValidAgent ||
          storedValidAgent ||
          session.snapshot?.agent ||
          session.lastKnownAgent ||
          "shell");
  const agent = agentMeta(agentKind, c);

  const { machine, cwd, gitInfo, branch, pr } = resolveSessionLocation(space, session, panesOfTab, st);

  const isAwaitingChildren = isSessionAwaitingChildren(session);
  const canAwaitChildren = canSessionAwaitChildren(session);
  const isOwnWorkingBadge =
    ownActivity === "working" ||
    (!isAwaitingChildren && isWorkingNow && ownActivity === "idle" && (session.children?.working || 0) === 0);
  let badge: Record<string, any> | null = null;
  if (ownActivity === "pending_approval") {
    badge = {
      id: "pending_approval",
      label: t("badge.pendingApproval"),
      color: c.blocked,
      bg: c.blockedSurface,
      dot: true,
    };
  } else if (ownActivity === "awaiting_input") {
    badge = { id: "awaiting_input", label: t("badge.awaitingInput"), color: c.indigo, bg: c.indigoSurface, dot: true };
  } else if (isOwnWorkingBadge) {
    badge = {
      id: "working",
      label: t("badge.working"),
      color: c.working,
      bg: c.workingSurface,
      dot: true,
      pulse: true,
    };
  } else if (isAwaitingChildren) {
    badge = {
      id: "awaiting_children",
      label: t("badge.awaitingSub"),
      color: c.working,
      bg: c.workingSurface,
      dot: true,
      pulse: true,
    };
  } else if (ownActivity === "failed") {
    badge = { id: "failed", label: t("badge.failed"), color: c.error, bg: c.errorSurface, dot: true };
  } else if (ownActivity === "plan_ready") {
    badge = { id: "plan_ready", label: t("badge.planReady"), color: c.violet, bg: c.violetSurface, dot: true };
  } else if (ownActivity === "completed" || unread) {
    badge = { id: "completed", label: t("badge.completed"), color: c.done, bg: c.doneSurface, dot: true };
  } else if (isUnloaded) {
    badge = { id: "sleeping", label: t("badge.sleeping"), color: c.dim, bg: c.sleepingSurface, dot: false };
  }

  const isScratch = Boolean(
    isScratchFolder(cwd, settings, machine) ||
      isScratchFolder(space?.folder, settings, machine) ||
      (isHomeFolder(cwd) && !gitInfo?.isGit && !gitInfo?.commonDir) ||
      (isHomeFolder(space?.folder) && !gitInfo?.isGit && !gitInfo?.commonDir) ||
      space?.name === "No project" ||
      session.snapshot?.isScratch
  );
  const isWorktree = Boolean(gitInfo?.isWorktree);
  const machineLabel = machine || getLocalHostLabel();
  const workingSince =
    session.workingSince ||
    session.awaitingChildrenSince ||
    tab?.working_since ||
    (isWorkingNow ? hostStatusSince : null) ||
    null;
  const statusSince =
    (session.primaryAttention?.source === "self" && session.primaryAttention.kind === ownActivity
      ? session.primaryAttention.sinceMs
      : null) ??
    (ownActivity !== "idle" ? hostStatusSince : null) ??
    null;

  const isManualTitle = session.titleSource === "manual";
  const cleanOpts = { cwd: cwd || space?.folder || "", spaceFolder: space?.folder || "" };
  const rawTabName = String(tab?.name || "").trim();
  const tabNameUsable = Boolean(rawTabName && !isAutoTabPlaceholder(rawTabName, space?.name));
  const liveSessionTitle = isManualTitle ? "" : extractSessionTitleFromPane(panesOfTab, agentMap, cleanOpts, termMap);
  const cleanedJsonlTitle =
    session.jsonlTitle && !isManualTitle ? cleanHarnessTitle(session.jsonlTitle, cleanOpts) : session.jsonlTitle || "";
  const cleanedMetaTitle =
    session.title && !isManualTitle ? cleanHarnessTitle(session.title, cleanOpts) : session.title || "";
  const metaTitleUsable =
    cleanedMetaTitle && !isAutoTabPlaceholder(cleanedMetaTitle, space?.name) ? cleanedMetaTitle : "";
  const cleanedSnapTitle =
    isUnloaded && session.snapshot?.title
      ? isManualTitle
        ? String(session.snapshot.title).trim()
        : cleanHarnessTitle(session.snapshot.title, cleanOpts)
      : "";
  const snapTitleUsable =
    cleanedSnapTitle && !isAutoTabPlaceholder(cleanedSnapTitle, space?.name) ? cleanedSnapTitle : "";

  const resolvedTitle = isManualTitle
    ? (session.title && !isAutoTabPlaceholder(session.title, space?.name) ? session.title : "") ||
      (tabNameUsable ? rawTabName : "") ||
      session.title ||
      ""
    : getAgentTitlePriority(agentKind) === "transcript-over-osc"
      ? cleanedJsonlTitle ||
        liveSessionTitle ||
        (tabNameUsable ? rawTabName : "") ||
        metaTitleUsable ||
        snapTitleUsable ||
        ""
      : liveSessionTitle ||
        cleanedJsonlTitle ||
        (tabNameUsable ? rawTabName : "") ||
        metaTitleUsable ||
        snapTitleUsable ||
        "";

  let title = resolvedTitle;
  let isUntitled = false;
  let promotedBranchTitle = false;
  let untitledSubLabel: string | null = null;
  if (!title) {
    isUntitled = true;
    const bTrim = String(branch || "").trim();
    const isGenericBranch =
      !bTrim ||
      /^(?:main|master|develop|trunk|head)$/i.test(bTrim) ||
      /^(?:keep|t3)[/-]\d{8,}(?:-[0-9a-f]{4,}){0,2}$/i.test(bTrim);
    if (!isManualTitle && !isGenericBranch) {
      title = bTrim;
      promotedBranchTitle = true;
      untitledSubLabel = t("thread.untitledWithAgent", { agent: agent.name });
    } else if (isManualTitle) {
      title = t("thread.untitled");
    } else {
      title = agentKind === "shell" ? t("thread.newShell") : t("thread.newAgentSession", { agent: agent.name });
    }
  }

  const baseItem: ResolvedSession = {
    tabId: tab?.id || session.id,
    spaceId: space?.id || session.spaceId,
    machine,
    machineLabel,
    space,
    tab,
    session,
    title,
    isUntitled,
    promotedBranchTitle,
    untitledSubLabel,
    agentKind,
    agent,
    cwd,
    branch,
    gitInfo,
    isScratch,
    isWorktree,
    pr,
    trackedPrs: Array.isArray(session.trackedPrs) ? session.trackedPrs : null,
    panes: panesOfTab,
    shelf,
    sidebarShelf,
    residency: session.residency,
    isUnloaded,
    settled,
    settledAt: settled ? (session.settledAt ?? null) : null,
    pinned,
    pinnedAt: session.pinnedAt ?? null,
    archived,
    archivedAt: session.archivedAt ?? null,
    snoozedActive,
    snoozedUntil: snoozedActive ? (session.snoozedUntil ?? null) : null,
    wake: session.wake ?? null,
    primaryAttention: session.primaryAttention ?? null,
    isWokeAttention: session.primaryAttention?.kind === "woke",
    isWorkingNow,
    isAwaitingChildren,
    canAwaitChildren,
    withinHysteresis: Boolean(isWorkingNow && session.workingLeftAt != null),
    workingSince,
    statusSince,
    isOwnBlocked,
    isBlocked,
    unread,
    ownActivity,
    effectiveActivity,
    statusKind: session.statusKind ?? null,
    statusMsg: session.statusMsg ?? null,
    statusProgress: session.statusProgress ?? null,
    badge,
    createdAt: session.createdAt || 0,
    updatedAt: session.updatedAt || session.lastActivityAt || 0,
    lastActivityAt: session.lastActivityAt || 0,
    children: session.children || EMPTY_CHILDREN_ROLLUP,
    recentFailedChildren: session.recentFailedChildren || [],
    guards: session.guards || EMPTY_SESSION_GUARDS,
    attentionSource: session.primaryAttention?.source || "none",
    detachedFromTab: session.detachedFromTab ?? null,
  };
  return baseItem;
}

export type SessionAttentionTone = "indigo" | "blocked" | "error" | "violet" | "done";
export type ElevatedAttentionTone = Exclude<SessionAttentionTone, "done">;

export interface SessionAttentionInput {
  settled?: boolean;
  snoozedActive?: boolean;
  archived?: boolean;
  isWorkingNow?: boolean;
  unread?: boolean;
  primaryAttention?: SessionAttention | null;
}

function resolveElevatedAttentionKind(item: ResolvedSession | SessionAttentionInput | null | undefined): string | null {
  if (!item || item.settled || item.snoozedActive || item.archived) return null;
  const attn = item.primaryAttention;
  if (attn) {
    if (attn.elevatesInActive === false) return null;
    if (attn.elevatesInActive || isElevatedAttentionKind(attn.kind)) return attn.kind;
  }
  const eff = (item as ResolvedSession).effectiveActivity;
  return isElevatedAttentionKind(eff) ? eff : null;
}

/**
 * SSOT predicate for whether a session belongs in the sidebar's "Needs Attention" shelf.
 * Mirrors `SessionView.primaryAttention` (elevatesInActive) + explicit `unread` flag so
 * read `completed` sessions (active, unsettled, unsnoozed, woke-dismissed, pinned, child-done)
 * never trap or jump to Attention.
 */
export function isSessionInAttentionGroup(item: ResolvedSession | SessionAttentionInput | null | undefined): boolean {
  if (!item || item.settled || item.snoozedActive || item.archived) return false;
  return resolveElevatedAttentionKind(item) !== null || Boolean(item.unread);
}

/** Rank of a thread that waits for the user, 0 for any other. Thread lists sort by it first. */
export function activeUrgency(item: ResolvedSession): number {
  if (item.settled || item.snoozedActive || !item.primaryAttention?.elevatesInActive) return 0;
  return item.primaryAttention.urgencyRank;
}

/**
 * SSOT attention tone resolver aligned with `SessionView.primaryAttention`.
 * Suppressed cleanly on `settled`, `snoozedActive`, and `archived` shelves.
 */
export function resolveSessionAttentionTone(
  item: ResolvedSession | SessionAttentionInput | null | undefined,
  opts: { includeUnread: false }
): ElevatedAttentionTone | null;
export function resolveSessionAttentionTone(
  item: ResolvedSession | SessionAttentionInput | null | undefined,
  opts?: { includeUnread?: boolean }
): SessionAttentionTone | null;
export function resolveSessionAttentionTone(
  item: ResolvedSession | SessionAttentionInput | null | undefined,
  { includeUnread = true }: { includeUnread?: boolean } = {}
): SessionAttentionTone | null {
  if (!item || item.settled || item.snoozedActive || item.archived) return null;
  const elevated = resolveElevatedAttentionKind(item);
  if (elevated) {
    switch (elevated) {
      case "awaiting_input":
        return "indigo";
      case "failed":
        return "error";
      case "plan_ready":
        return "violet";
      case "pending_approval":
      case "woke":
        return "blocked";
    }
  }
  if (includeUnread && item.unread) return "done";
  return null;
}

/**
 * SSOT gate for the inline "Settle" action pill shown on unread rows inside Needs Attention.
 */
export function canShowUnreadSettlePill(
  item: ResolvedSession | SessionAttentionInput | null | undefined,
  inAttn: boolean
): boolean {
  return Boolean(
    inAttn &&
      item &&
      !item.settled &&
      !item.snoozedActive &&
      !item.archived &&
      item.unread &&
      resolveElevatedAttentionKind(item) === null &&
      !item.isWorkingNow
  );
}

export function formatSessionClock(
  item: ResolvedSession,
  timestampFormat: string,
  nowMs = Date.now()
): { age: string; workDur: string; waitAge: string; snoozedLeft: string } {
  const age = item.lastActivityAt ? formatRelativeAge(item.lastActivityAt, timestampFormat, nowMs) : "";
  const workDur = item.workingSince ? formatDurationCompact(Math.max(0, nowMs - item.workingSince)) : "";
  const waitAge = item.statusSince ? formatStatusAge(item.statusSince, nowMs) : "";
  const snoozedLeft = item.snoozedUntil ? formatTimeLeft(item.snoozedUntil - nowMs) : "";
  return { age, workDur, waitAge, snoozedLeft };
}

// =========================================================================
// Effective Worktree & Settled Cleanup Rules (Global + Project Override)
// =========================================================================

export function resolveCleanupRule(settings: KeepSettings | null | undefined, projectKey: string): WorktreeCleanupRule {
  const globalRule: WorktreeCleanupRule = settings?.worktreeCleanup || DEFAULT_WORKTREE_CLEANUP;
  const overrides = settings?.projectCleanupOverrides || {};
  const ck = projectOverrideKeyForProject(projectKey);
  const ov = overrides[projectKey] || (ck ? overrides[ck] : null);
  if (!ov || !ov.mode || ov.mode === "inherit") return globalRule;
  if (ov.mode !== "custom") return { ...OFF_WORKTREE_CLEANUP_DEFAULTS };
  const base = globalRule.mode !== "custom" ? OFF_WORKTREE_CLEANUP_DEFAULTS : globalRule;
  return { ...base, ...ov, mode: "custom" };
}

const WORKTREE_NOTE_KEYS: Record<string, string> = {
  never: "confirm.worktreeNever",
  "tracked-changes": "confirm.worktreeTracked",
  "uncommitted-changes": "confirm.worktreeUncommitted",
  "any-local-files": "confirm.worktreeAnyFile",
};

/** Which thread a delete is about: its title, then project, branch and a machine other than this one. */
export function deleteSubject(tabId: string): { title: string; place: string } {
  const st = getState();
  const m = lookupSessionView(st.sessions, tabId);
  const allSpaces = spaces();
  const space = allSpaces.find((sp) => sp.id === m?.spaceId || sp.tabs?.some((tb) => tb.id === tabId));
  const machine = m?.machine ?? m?.snapshot?.machine ?? space?.machine ?? null;
  const cwd = m?.snapshot?.cwd || space?.folder || "";
  const git = st.gitCache[locKey(machine, cwd)] ?? (machine == null ? st.gitCache[cwd] : null);
  const own =
    cwd || space
      ? resolveEffectiveProject(space ?? { machine, folder: cwd }, git, getSettings().sidebarProjectGroupingMode)
      : null;
  const unified =
    getUnifiedProjects(st, allSpaces).find((p) => space && p.spaceIds.includes(space.id)) ??
    (own?.folder ? findUnifiedProjectByKey(projectStorageKey(machine, own.folder), st, allSpaces) : null);
  const project = unified?.name || (own && !own.isScratch ? own.name : t("common.noProject"));
  const branch = m?.snapshot?.branch || m?.branch || git?.branch;
  return {
    title: threadLabel(tabId, m),
    place: [project, branch, machine && machine !== "local" ? formatHostLabel(machine) : null]
      .filter(Boolean)
      .join(" · "),
  };
}

/**
 * What a delete of these threads does to their Git worktrees, or null when it removes none. It follows
 * the daemon: the project's rule decides, and a worktree another thread uses stays.
 */
export function worktreeDeleteNote(tabIds: string[]): { text: string; danger: boolean } | null {
  const st = getState();
  const deleted = new Set(tabIds.flatMap((id) => [id, lookupSessionView(st.sessions, id)?.id || id]));
  const allSpaces = spaces();
  const folderOf = (m: SessionView, sp: SpaceInfo | undefined): string => m.snapshot?.cwd || sp?.folder || "";
  const removed = new Set<string>();
  let level = Infinity;
  const levels = Object.keys(WORKTREE_NOTE_KEYS);
  for (const tabId of tabIds) {
    const m = lookupSessionView(st.sessions, tabId);
    const space = allSpaces.find((sp) => sp.id === m?.spaceId || sp.tabs?.some((tb) => tb.id === tabId));
    if (!m) continue;
    const machine = m.machine ?? m.snapshot?.machine ?? space?.machine ?? null;
    const cwd = folderOf(m, space);
    const git = st.gitCache[locKey(machine, cwd)] ?? (machine == null ? st.gitCache[cwd] : null);
    if (!git?.isWorktree || !git.root) continue;
    const settings = getMachineSettings(machine);
    const mainRoot = git.commonDir?.endsWith("/.git") ? git.commonDir.slice(0, -5) : null;
    const keys = [cwd, git.root, mainRoot, space?.folder].map((folder) =>
      folder ? projectOverrideKeyForProject({ folder, machine }) : ""
    );
    const rule = resolveCleanupRule(settings, keys.find((key) => settings.projectCleanupOverrides?.[key]) || "");
    if (rule.mode !== "custom" || !rule.worktreeOnDelete) continue;
    const root = canonicalComparePath(git.root, machine);
    const inside = (folder: string | null | undefined): boolean => {
      const path = canonicalComparePath(folder, machine);
      return path === root || path.startsWith(`${root}/`);
    };
    const shared =
      allSpaces.some(
        (sp) => (sp.machine ?? null) === machine && inside(sp.folder) && sp.tabs?.some((tb) => !deleted.has(tb.id))
      ) ||
      Object.values(st.sessions).some(
        (other) =>
          !deleted.has(other.id) &&
          (other.machine ?? other.snapshot?.machine ?? null) === machine &&
          inside(other.snapshot?.cwd)
      );
    if (shared) continue;
    removed.add(locKey(machine, root));
    const at = levels.indexOf(rule.worktreeKeepWhen || "uncommitted-changes");
    level = Math.min(level, at < 0 ? 0 : at);
  }
  if (!removed.size) return null;
  return { text: t(WORKTREE_NOTE_KEYS[levels[level]], { n: removed.size }), danger: level === 0 };
}

export function isCleanupRuleActive(rule: WorktreeCleanupRule | null | undefined): boolean {
  if (!rule || rule.mode !== "custom") return false;
  return Boolean(rule.worktreeOnMerge || rule.worktreeSettledAfterDays != null || rule.worktreeUnchanged);
}

/** Whether a rule removes anything: settled threads, or worktrees on delete and on close. */
export function cleanupRuleActs(rule: WorktreeCleanupRule): boolean {
  return (
    isCleanupRuleActive(rule) || (rule.mode === "custom" && Boolean(rule.worktreeOnDelete || rule.worktreeOnClose))
  );
}

export function anyCleanupRuleActive(settings: KeepSettings | null | undefined): boolean {
  if (!settings) return false;
  if (isCleanupRuleActive(settings.worktreeCleanup)) return true;
  const overrides = settings.projectCleanupOverrides;
  if (overrides && typeof overrides === "object") {
    for (const [key, ov] of Object.entries(overrides)) {
      if (!ov || (ov as any).mode === "inherit") continue;
      if (isCleanupRuleActive(resolveCleanupRule(settings, key))) return true;
    }
  }
  return false;
}

/** The settings beside the cleanup rules that decide what may be removed, and when. */
const REMOVAL_KEYS = [
  "settledThreadCleanupAction",
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleOnMerge",
  "sidebarAutoSettleKeepPullRequests",
  "worktreeBaseDir",
] as const;

type CleanupSettings = Pick<
  KeepSettings,
  "worktreeCleanup" | "projectCleanupOverrides" | (typeof REMOVAL_KEYS)[number]
>;

/** One edit of a scope's settings: values to write, or a key to reset (null: everything of its own). */
export type ScopeEdit = { patch: Record<string, any> } | { reset: string | null };

/** `edit` as the cleanup values it writes, or null when it touches none. */
function cleanupPatch(scope: string | null, edit: ScopeEdit): Record<string, any> | null {
  if ("patch" in edit) {
    const { patch } = edit;
    const touches =
      patch.worktreeCleanup || patch.projectCleanupOverrides || REMOVAL_KEYS.some((key) => patch[key] !== undefined);
    return touches ? patch : null;
  }
  const base: Record<string, any> = scope ? getFleetSettings() : DEFAULT_SETTINGS;
  const rule: Record<string, any> = base.worktreeCleanup || DEFAULT_WORKTREE_CLEANUP;
  switch (edit.reset) {
    case null: {
      const own = getScopeSettings(scope).projectCleanupOverrides || {};
      const projectCleanupOverrides = Object.fromEntries(Object.keys(own).map((key) => [key, null]));
      return { ...pickKeys(base, REMOVAL_KEYS), worktreeCleanup: rule, projectCleanupOverrides };
    }
    case "worktreeCleanup":
      return { worktreeCleanup: rule };
    default: {
      if ((REMOVAL_KEYS as readonly string[]).includes(edit.reset)) return { [edit.reset]: base[edit.reset] };
      if (!edit.reset.startsWith("worktreeCleanup.")) return null;
      const sub = edit.reset.slice("worktreeCleanup.".length);
      return { worktreeCleanup: { [sub]: rule[sub] } };
    }
  }
}

/** A resolved rule with the settings of its machine: all that decides what may be removed. */
interface Removal {
  rule: WorktreeCleanupRule;
  settings: CleanupSettings;
}

/** Worktree protection from strongest to weakest; an unknown value counts as the default, as in the daemon. */
const KEEP_WHEN_RANK: Record<string, number> = {
  "any-local-files": 0,
  "uncommitted-changes": 1,
  "tracked-changes": 2,
  never: 3,
};

const keepWhenRank = (rule: WorktreeCleanupRule): number => KEEP_WHEN_RANK[rule.worktreeKeepWhen || ""] ?? 1;

/** Days each trigger waits before it removes something; null while it is off. */
function removalTriggers(rule: WorktreeCleanupRule) {
  const days = rule.worktreeSettledAfterDays ?? null;
  const when = (on: unknown, wait = 0): number | null => (rule.mode === "custom" && on ? wait : null);
  return {
    settled: when(days !== null, days ?? 0),
    merged: when(rule.worktreeOnMerge),
    // An unchanged worktree also waits for the settled days, when there are any.
    unchanged: when(rule.worktreeUnchanged, days ?? 0),
    onDelete: when(rule.worktreeOnDelete),
    onClose: when(rule.worktreeOnClose),
  };
}

/**
 * Days until a thread is settled, by hand and, once idle, by the daemon: one without a pull request, with an
 * open one and with finished ones. Null when it never is.
 */
function settleWaits(s: CleanupSettings): Array<number | null> {
  const days = Number(s.sidebarAutoSettleAfterDays) || null;
  return [0, days, s.sidebarAutoSettleKeepPullRequests ? null : days, s.sidebarAutoSettleOnMerge ? 0 : days];
}

/**
 * Whether closing a tab may remove worktrees under `now` that it leaves alone under `was`. Any other folder
 * counts, one inside the old included: what `~` and links lead to is known only on each machine.
 */
function widensManagedFolder(was: string | undefined, now: string | undefined): boolean {
  const next = (now || "").trim();
  // The daemon never takes the root for a worktree folder.
  return next !== "" && next !== "/" && next !== (was || "").trim();
}

/**
 * Whether `now` may remove anything `was` would keep: a trigger turned on or waits less, threads settle that
 * did not or sooner, protection got weaker, more folders count as Keep's own, or settled threads are deleted
 * instead of only losing their worktree (Archive removes it too).
 */
function widensRemoval(was: Removal, now: Removal): { threads: boolean; worktrees: boolean } {
  const before = removalTriggers(was.rule);
  const after = removalTriggers(now.rule);
  const weaker = keepWhenRank(now.rule) > keepWhenRank(was.rule);
  const deletes = (r: Removal) => (r.settings.settledThreadCleanupAction ?? "delete_thread") === "delete_thread";
  const wasSettles = settleWaits(was.settings);
  const nowSettles = settleWaits(now.settings);
  const out = { threads: false, worktrees: false };
  for (const [name, wait] of Object.entries(after)) {
    if (wait === null) continue;
    const prev = before[name as keyof typeof before];
    const sweeps = name !== "onDelete" && name !== "onClose";
    const more =
      weaker ||
      prev === null ||
      wait < prev ||
      (sweeps &&
        nowSettles.some((settle, i) => {
          const before = wasSettles[i];
          // Sooner by itself is enough: a daemon that was off counts from when it settled the thread.
          return settle !== null && (before === null || settle < before);
        })) ||
      (name === "onClose" && widensManagedFolder(was.settings.worktreeBaseDir, now.settings.worktreeBaseDir));
    if (more) out.worktrees = true;
    if (sweeps && deletes(now) && (more || !deletes(was))) out.threads = true;
  }
  return out;
}

/** A scope in which an edit lets Keep remove more than before. */
export interface WidenedScope {
  /** Name for the question. */
  place: string;
  /** The rule the edit was made on, as opposed to one that follows it. */
  edited: boolean;
  /** Settled threads are deleted that were kept. Otherwise only worktrees go. */
  threads: boolean;
  /** The rule removes worktrees whatever they hold. */
  unprotected: boolean;
}

/** Every scope whose resolved rule may remove more after `edit`: Fleet Common, machines, their projects. */
export function widenedCleanup(scope: string | null, edit: ScopeEdit): WidenedScope[] {
  const out: WidenedScope[] = [];
  const patch = cleanupPatch(scope, edit);
  if (!patch) return out;
  const hintOf = (target: string | null) => (!target || target === LOCAL_SCOPE_ID ? "local" : target);
  const ruleOf = (s: CleanupSettings) => (s.worktreeCleanup || DEFAULT_WORKTREE_CLEANUP) as WorktreeCleanupRule;
  const projectsOf = (s: CleanupSettings, target: string | null): Record<string, any> =>
    Object.fromEntries(
      Object.entries(s.projectCleanupOverrides || {}).map(([key, rule]) => [
        canonicalProjectOverrideKey(key, hintOf(target)),
        rule,
      ])
    );
  const editedProjects = new Set(
    Object.keys(patch.projectCleanupOverrides || {}).map((key) => canonicalProjectOverrideKey(key, hintOf(scope)))
  );

  const add = (place: string, edited: boolean, pairs: Array<[Removal, Removal]>) => {
    const more = pairs.filter(([was, now]) => {
      const { threads, worktrees } = widensRemoval(was, now);
      return threads || worktrees;
    });
    if (more.length === 0) return;
    out.push({
      place,
      edited,
      threads: more.some(([was, now]) => widensRemoval(was, now).threads),
      unprotected: more.some(([, now]) => now.rule.worktreeKeepWhen === "never"),
    });
  };
  const checkRule = (was: CleanupSettings, now: CleanupSettings, place: string, edited: boolean) =>
    add(place, edited, [
      [
        { rule: ruleOf(was), settings: was },
        { rule: ruleOf(now), settings: now },
      ],
    ]);
  /**
   * The daemon takes the first project rule it finds for a thread: its folder, worktree, main repository,
   * then space. Which rules one thread can meet, and in which order, is not known here, nor are threads yet
   * to come. So where a rule goes, any other one or the rule of the machine may take over; where a rule
   * comes, it may take over from any of them.
   */
  const checkProjects = (was: CleanupSettings, now: CleanupSettings, target: string) => {
    const wasRules = was.projectCleanupOverrides || {};
    const nowRules = now.projectCleanupOverrides || {};
    const removal = (s: CleanupSettings, key: string | null): Removal => ({
      rule: key === null ? ruleOf(s) : resolveCleanupRule(s as KeepSettings, key),
      settings: s,
    });
    const follows = (rule: Record<string, any>) => !rule.mode || rule.mode === "inherit";
    for (const key of new Set([...Object.keys(wasRules), ...Object.keys(nowRules)])) {
      const own = wasRules[key];
      const next = nowRules[key];
      let pairs: Array<[Removal, Removal]>;
      if (own && next) {
        if (follows(own) && follows(next)) continue;
        pairs = [[removal(was, key), removal(now, key)]];
      } else if (own) {
        pairs = [...Object.keys(nowRules), null].map((other) => [removal(was, key), removal(now, other)]);
      } else {
        pairs = [...Object.keys(wasRules), null].map((other) => [removal(was, other), removal(now, key)]);
      }
      const name = key.split(/[/\\]/).filter(Boolean).pop() || key;
      add(target === LOCAL_SCOPE_ID ? name : `${name} (@${target})`, editedProjects.has(key), pairs);
    }
  };
  const machineName = (target: string) => (target === LOCAL_SCOPE_ID ? formatLocalMachineScope() : `@${target}`);

  const stored = getScopeSettings(scope);
  const before: CleanupSettings = { ...stored, projectCleanupOverrides: projectsOf(stored, scope) };
  const after: CleanupSettings = {
    ...before,
    ...pickKeys(patch, REMOVAL_KEYS),
    worktreeCleanup: { ...ruleOf(before), ...patch.worktreeCleanup },
    projectCleanupOverrides: patch.projectCleanupOverrides
      ? mergeProjectOverrideMap(
          "projectCleanupOverrides",
          stored.projectCleanupOverrides,
          patch.projectCleanupOverrides,
          hintOf(scope)
        )
      : before.projectCleanupOverrides,
  };
  checkRule(before, after, scope ? machineName(scope) : t("settings.scopeAll"), editedProjects.size === 0);
  if (scope) {
    checkProjects(before, after, scope);
    return out;
  }
  // Fleet Common reaches every machine, under the fields that machine sets itself.
  for (const target of [LOCAL_SCOPE_ID, ...remoteScopeNames()]) {
    const own = getScopeSettings(target);
    const was: CleanupSettings = { ...own, projectCleanupOverrides: projectsOf(own, target) };
    // The daemon drops a machine value equal to Fleet Common, so one that matches a queued Fleet edit follows it too.
    const kept = Object.keys(ruleOf(after)).filter(
      (sub) => hasScopeOverride(target, `worktreeCleanup.${sub}`) && ruleOf(was)[sub] !== ruleOf(before)[sub]
    );
    const ownKeys = REMOVAL_KEYS.filter((key) => hasScopeOverride(target, key) && was[key] !== before[key]);
    const now: CleanupSettings = {
      ...after,
      ...pickKeys(was, ownKeys),
      worktreeCleanup: {
        ...ruleOf(after),
        ...Object.fromEntries(kept.map((sub) => [sub, ruleOf(was)[sub]])),
      },
      projectCleanupOverrides: was.projectCleanupOverrides,
    };
    // A machine without values of its own is part of "All machines".
    if (kept.length > 0 || ownKeys.length > 0) checkRule(was, now, machineName(target), false);
    checkProjects(was, now, target);
  }
  return out;
}

function applyScopeEdit(scope: string | null, edit: ScopeEdit): void {
  if ("patch" in edit) updateScopeSettings(scope, edit.patch);
  else resetScopeSettings(scope, edit.reset);
}

/** Writes the edit that `changeScopeSettings` asked about, after a yes. */
export function applyConfirmedEdit({
  scope,
  edit,
  ask,
}: {
  scope: string | null;
  edit: ScopeEdit;
  ask?: string;
}): void {
  applyScopeEdit(scope, edit);
  if (ask) setShared("keep.confirmedEdit", ask);
}

/** Whether the last edit confirmed in a dialog is the one that was asked about as `ask`. */
export function isEditConfirmed(ask: string): boolean {
  return shared("keep.confirmedEdit") === ask;
}

/**
 * The one way a control changes the settings of a scope. An edit after which Keep may remove a thread or a
 * worktree that it keeps today asks first, and is written whole or not at all. False while it waits.
 *
 * `direct`: a switch or a condition with its outcome and protection shown beside it. It asks only when it
 * reaches a rule other than its own. `always`: asks in any case. `ask`: names the question for
 * `isEditConfirmed`.
 */
export function changeScopeSettings(
  scope: string | null,
  edit: ScopeEdit,
  { direct = false, always = false, ask }: { direct?: boolean; always?: boolean; ask?: string } = {}
): boolean {
  const widened = widenedCleanup(scope, edit);
  if (!always && (widened.length === 0 || (direct && widened.every((w) => w.edited)))) {
    applyScopeEdit(scope, edit);
    return true;
  }
  const threads = widened.some((w) => w.threads);
  const unprotected = always || widened.some((w) => w.unprotected);
  // An edit of the folder alone says which folder it is about.
  const patch = cleanupPatch(scope, edit) || {};
  const folder = Object.keys(patch).length === 1 ? patch.worktreeBaseDir : null;
  const [title, message, confirmLabel] = threads
    ? ["settings.lcDeleteConfirmTitle", "settings.lcDeleteConfirmMsg", "settings.lcDeleteConfirmYes"]
    : unprotected
      ? ["settings.lcNeverConfirmTitle", "settings.lcNeverConfirmMsg", "settings.lcNeverConfirmYes"]
      : folder
        ? ["settings.locConfirmTitle", "settings.locConfirmMsg", "settings.locConfirmYes"]
        : ["settings.lcRemoveConfirmTitle", "settings.lcRemoveConfirmMsg", "settings.lcRemoveConfirmYes"];
  const shown = widened.slice(0, 3).map((w) => w.place);
  if (widened.length > shown.length) shown.push(t("settings.lcConfirmMore", { count: widened.length - shown.length }));
  openConfirmDialog({
    title: t(title),
    message:
      threads && unprotected
        ? `${t(message)} ${t("settings.lcNeverConfirmMsg")}`
        : t(message, { folder: folder || "" }),
    note: shown.length > 0 ? { text: t("settings.lcConfirmPlaces", { places: shown.join(", ") }) } : null,
    confirmLabel: t(confirmLabel),
    cancelLabel: unprotected && !threads ? t("settings.lcNeverConfirmNo") : null,
    destructive: true,
    action: { type: "scopeEdit", scope, edit, ask },
  });
  return false;
}

// =========================================================================
// Thread State Machine Actions (Settle, Unsettle, Snooze, Pin, Archive, Delete)
// =========================================================================

function getTabMachine(tabId: string): string | null {
  if (typeof tabId === "string") {
    const idx = tabId.indexOf("/");
    if (idx > 0) return tabId.slice(0, idx);
  }
  const sp = spaces().find((s) => s.tabs?.some((t) => t.id === tabId)) as any;
  if (sp?.machine) return sp.machine;
  const st = getState();
  const sess = lookupSessionView(st.sessions, tabId);
  return sess?.machine ?? sess?.snapshot?.machine ?? null;
}

function clearResumingEntry(tabId: string | null | undefined, metaKey: string): void {
  endActionFlightMatching((entry) => !entry.phase && isResumeAction(entry) && actionMatchesTab(entry, tabId, metaKey));
}

async function callLifecycleMutation(
  entry: ActionEntry,
  method: string,
  params: Record<string, unknown>,
  delegated: boolean
): Promise<Record<string, unknown> | null> {
  const id = handOffLifecycleAction(entry, delegated);
  let checkingResult = false;
  try {
    let dispatched = false;
    const res = await sendDaemonRpc(
      (client) => {
        dispatched = true;
        return client.request(method, params, MUTATION_RPC_OPTIONS);
      },
      { _autoStartRetried: true }
    );
    if (!readActionFlight().some((item) => item.id === id)) return null;
    if (!dispatched) {
      // No client to send through (checking mode, or the client was replaced): nothing reached the daemon.
      showToast(t("toast.notSent"));
      return null;
    }
    if (!replyFromReplacedHistory(entry.machine, res)) return res;
    checkingResult = true;
    markLifecycleResultUnknown(entry, id);
    return null;
  } catch (error) {
    if (!readActionFlight().some((item) => item.id === id)) return null;
    const err = error as MutationRpcError | null;
    if (rpcNotWritten(err)) {
      showToast(t("toast.notSent"));
    } else if (rpcDeliveryUnknown(err)) {
      checkingResult = true;
      markLifecycleResultUnknown(entry, id);
    } else {
      showToast(formatDaemonError(err, entry.machine));
      if (_daemonSyncOwner) syncSnapshotFromDaemon().catch(() => {});
    }
    return null;
  } finally {
    if (!checkingResult) endActionFlightMatching((item) => item.id === id);
  }
}

/** Keeps a lifecycle action whose outcome is unknown until a snapshot shows it. */
function markLifecycleResultUnknown(entry: ActionEntry, id: string): void {
  writeActionFlight(readActionFlight().map((item) => (item.id === id ? { ...item, phase: "sent-unknown" } : item)));
  if (_daemonSyncOwner) {
    scheduleOutboxReconcile();
  } else {
    void requestResultSnapshot(entry.machine, true);
  }
}

function dispatchCompoundShelfTransition({
  tabId,
  shouldResume = false,
  outboxMethod,
  outboxParams,
  intent,
  patch,
  dedupeKey,
  actionName = null,
  delegatedFromUi = false,
}: {
  tabId: string;
  shouldResume?: boolean;
  outboxMethod: string;
  outboxParams: Record<string, any>;
  intent?: PendingIntent | null;
  patch: Record<string, any>;
  dedupeKey: string;
  actionName?: string | null;
  delegatedFromUi?: boolean;
}): boolean | Promise<boolean> {
  const existing = lookupSessionView(getState().sessions, tabId);
  const metaKey = existing?.id || tabId;
  const machine = getTabMachine(metaKey);
  if (!shouldResume) {
    if (delegatedFromUi) clearResumingEntry(tabId, metaKey);
    enqueueDaemonMutation({
      method: outboxMethod,
      params: outboxParams,
      threadKey: metaKey,
      intent,
      dedupeKey,
      patch,
    });
    return false;
  }
  if (!isDaemonConnected()) {
    if (delegatedFromUi) clearResumingEntry(tabId, metaKey);
    enqueueDaemonMutation({
      method: outboxMethod,
      params: outboxParams,
      threadKey: metaKey,
      intent,
      dedupeKey,
      patch,
    });
    if (!(typeof checking === "function" && checking())) {
      showToast(t("toast.daemonDisconnected", { host: getLocalHostLabel() }));
    }
    return false;
  }
  if (!delegatedFromUi && hasVisibleAction("resume", tabId, metaKey)) return false;

  const tabPanes = panes().filter((p) => p.tab === tabId || normalizeTabId(p.tab) === normalizeTabId(tabId));
  const dormant = tabPanes.find((p) => p.mod === "keep-dormant" || p.mod === "t3-dormant") || tabPanes[0];
  removeOutboxMatching((item) => item?.threadKey === metaKey || item?.threadKey === tabId);

  if (focused()?.tab === tabId || shouldRetainFocusForTransition(tabId, focused())) {
    armFocusRetain(tabId, "resume");
  }
  markKeepDocWrite({ machine });
  const entry = {
    kind: "compound_shelf",
    action: actionName,
    dedupeKey: `shelf:${actionName}:${metaKey}`,
    tabId,
    metaKey,
    machine,
    intent,
    patch,
    dormantPane: dormant?.pane ?? null,
  };
  if (!delegatedFromUi && actionName && shouldDelegateLifecycleRpcToHeader()) return enqueueDaemonAction(entry);

  return callLifecycleMutation(
    { ...entry, method: outboxMethod, params: outboxParams },
    outboxMethod,
    { ...outboxParams, resume_if_unloaded: true },
    delegatedFromUi
  ).then((res) => {
    if (res && typeof res === "object") {
      markKeepDocWrite({ machine });
    }
    if (res?.session && typeof res.session === "object") {
      applyLifecycleSession(metaKey, machine, res.session as SessionView);
    }
    if (!res || res.resumed === false) {
      clearFocusRetain(tabId);
    }
    return Boolean(res && (res.resumed ?? true));
  });
}

function applyLifecycleSession(metaKey: string, machine: string | null, session: SessionView): void {
  const norm = normalizeSessionView(session, machine == null, machine, metaKey);
  if (!norm || isStaleSessionView(metaKey, norm)) return;
  mutateState((d) => {
    d.sessions[metaKey] = { ...norm, id: metaKey };
  });
}

const USER_SHELF_MOVE_TTL_MS = SIDEBAR_MOTION.userMoveWindowMs;
/** Sidebar sections a thread is in while it is neither snoozed nor settled. */
const LIVE_SECS = ["attn", "pinned", "active", "working"] as const;

/**
 * Records that the user just acted on a thread: the sections that action can send it to
 * and, for an action that only moves a thread out of certain sections, those sections. The
 * sidebar animates a matching move as a user action (the row travels) rather than a
 * background change; any other move stays a background move.
 */
export function noteUserShelfMove(tabId: string, secs: readonly string[], from?: readonly string[]): void {
  if (!tabId) return;
  const now = Date.now();
  const prev = (shared("keep.userShelfMoves") as Record<string, SidebarUserMove> | null) || {};
  const mark: SidebarUserMove = from ? { at: now, secs: [...secs], from: [...from] } : { at: now, secs: [...secs] };
  const next: Record<string, SidebarUserMove> = { [tabId]: mark };
  for (const [key, prevMark] of Object.entries(prev)) {
    if (key !== tabId && now - Number(prevMark?.at) < USER_SHELF_MOVE_TTL_MS) next[key] = prevMark;
  }
  setShared("keep.userShelfMoves", next);
}

export function pinThread(
  tabId: string,
  opts: { _delegatedFromUi?: boolean } | null = null
): boolean | Promise<boolean> {
  // An unread or blocked row that is pinned can stand in Needs attention ahead of Pinned.
  noteUserShelfMove(tabId, ["pinned", "attn"]);
  const now = Date.now();
  const delegatedFromUi = Boolean(opts?._delegatedFromUi);
  const existing = lookupSessionView(getState().sessions, tabId);
  const metaKey = existing?.id || tabId;
  const machine = getTabMachine(metaKey);
  const ms = getMachineSettings(machine);
  const shouldResume = Boolean(isRawSessionUnloaded(metaKey, existing) && ms.autoResumeOnUnsettle);
  if (!isDaemonConnected()) run("tab.unsettle", { id: tabId });
  const target = resolveDaemonTarget(machine);
  const wireId = wireTabIdForMachine(metaKey, machine);
  return dispatchCompoundShelfTransition({
    tabId,
    shouldResume,
    actionName: "pin",
    delegatedFromUi,
    outboxMethod: "session.pin",
    outboxParams: { ...toRpcTargetParams(target), tab_id: wireId, pinned: true },
    intent: { kind: "pin", pinned: true },
    dedupeKey: `pin:${metaKey}`,
    patch: {
      shelf: "pinned",
      pinnedAt: now,
      snoozedUntil: null,
      snoozedAt: null,
      wake: null,
      settledAt: null,
      settledReason: null,
      settledWhileWorking: false,
    },
  });
}

export function unpinThread(tabId: string, skipConfirm = false): void {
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
  noteUserShelfMove(tabId, ["active", "working"], ["pinned"]);
  const existing = lookupSessionView(getState().sessions, tabId);
  const metaKey = existing?.id || tabId;
  const machine = getTabMachine(metaKey);
  enqueueDaemonMutation({
    method: "session.pin",
    params: {
      ...toRpcTargetParams(resolveDaemonTarget(machine)),
      tab_id: wireTabIdForMachine(metaKey, machine),
      pinned: false,
    },
    threadKey: metaKey,
    intent: { kind: "pin", pinned: false },
    dedupeKey: `pin:${metaKey}`,
    patch: { shelf: "active", pinnedAt: null },
  });
}

export function settleThread(tabId: string, reason = "manual", opts: { cascade?: string | null } | null = null): void {
  noteUserShelfMove(tabId, ["settled"]);
  const now = Date.now();
  const existing = lookupSessionView(getState().sessions, tabId);
  const metaKey = existing?.id || tabId;
  const machine = getTabMachine(metaKey);
  const tabPanes = panes().filter((p) => p.tab === tabId);
  const termMap = new Map(terminals().map((t) => [t.address, t]));
  const agentMap = new Map(agents().map((a) => [a.address, a]));
  const { status, maxTurn } = pickHighestStatus(tabPanes, termMap, agentMap, null);
  const effAct = existing?.effectiveActivity || status;
  const isCurrentlyActive = Boolean(existing?.isWorkingEffective) || isBusyActivity(effAct);
  const nextLastTurn = Math.max(existing?.lastTurn || 0, maxTurn || 0);
  const nextSeenTurn = Math.max(existing?.seenTurn || 0, nextLastTurn);
  const activeTab = focused()?.tab;
  if (!isDaemonConnected() && tabId && tabId !== activeTab) {
    run("tab.settle", { id: tabId });
  }
  const extraParams: Record<string, any> = {};
  if (opts && typeof opts.cascade === "string" && opts.cascade) extraParams.cascade = opts.cascade;
  enqueueDaemonMutation({
    method: "session.settle",
    params: {
      ...toRpcTargetParams(resolveDaemonTarget(machine)),
      tab_id: wireTabIdForMachine(metaKey, machine),
      settled: true,
      reason,
      ...extraParams,
    },
    threadKey: metaKey,
    intent: { kind: "settle", settled: true, reason },
    dedupeKey: `settle:${metaKey}`,
    patch: {
      shelf: "settled",
      settledAt: now,
      settledReason: reason,
      settledWhileWorking: isCurrentlyActive,
      lastTurn: nextLastTurn,
      seenTurn: nextSeenTurn,
      unread: false,
      snoozedUntil: null,
      snoozedAt: null,
      wake: null,
      pinnedAt: null,
    },
  });
}

export function unsettleThread(
  tabId: string,
  { skipAutoResume = false, _delegatedFromUi = false }: { skipAutoResume?: boolean; _delegatedFromUi?: boolean } = {}
): boolean | Promise<boolean> {
  noteUserShelfMove(tabId, LIVE_SECS, ["settled"]);
  const existing = lookupSessionView(getState().sessions, tabId);
  const metaKey = existing?.id || tabId;
  const machine = getTabMachine(metaKey);
  const ms = getMachineSettings(machine);
  const shouldResume = !skipAutoResume && Boolean(isRawSessionUnloaded(metaKey, existing) && ms.autoResumeOnUnsettle);
  if (!isDaemonConnected()) run("tab.unsettle", { id: tabId });
  const target = resolveDaemonTarget(machine);
  const wireId = wireTabIdForMachine(metaKey, machine);
  return dispatchCompoundShelfTransition({
    tabId,
    shouldResume,
    actionName: "unsettle",
    delegatedFromUi: Boolean(_delegatedFromUi),
    outboxMethod: "session.settle",
    outboxParams: { ...toRpcTargetParams(target), tab_id: wireId, settled: false, reason: null },
    intent: { kind: "settle", settled: false },
    dedupeKey: `settle:${metaKey}`,
    patch: {
      shelf: "active",
      settledAt: null,
      settledReason: null,
      settledWhileWorking: false,
      wake: null,
    },
  });
}

function isLiveTerminalBusyForSettle(term: Record<string, any>, agent: Record<string, any> | null): boolean {
  const rawTermSt =
    typeof term?.status === "object" && term?.status !== null
      ? term.status.state
      : (term?.status ?? term?.report?.state);
  const rawTerm = String(rawTermSt ?? "")
    .trim()
    .toLowerCase();
  // Host agents() rolls an errored terminal up to "blocked", while the terminal record keeps "error".
  if (rawTerm === "error" || rawTerm === "failed") return false;
  const raw = String(agent?.status ?? rawTermSt ?? "")
    .trim()
    .toLowerCase();
  if (
    raw === "working" ||
    raw === "running" ||
    raw === "busy" ||
    raw === "pending_approval" ||
    raw === "awaiting_input" ||
    raw === "waiting" ||
    raw === "input"
  ) {
    return true;
  }
  if (raw === "blocked" || raw === "approval") {
    const kind = terminalStatusKind(term, agent);
    return kind !== "plan" && kind !== "plan_ready";
  }
  return false;
}

function countLiveDescendantsFromCore(tabId: string, { busyOnly }: { busyOnly: boolean }): number {
  if (!tabId) return 0;
  const allSpaces = (typeof spaces === "function" ? spaces() : []) as Array<Record<string, any>>;
  const allPanes = (typeof panes === "function" ? panes() : []) as Array<Record<string, any>>;
  const allTerms = (typeof terminals === "function" ? terminals() : []) as Array<Record<string, any>>;
  const allAgents = (typeof agents === "function" ? agents() : []) as Array<Record<string, any>>;

  const liveTabIds = new Set<string>();
  for (const sp of allSpaces) {
    for (const tb of sp?.tabs || []) {
      if (tb?.id) liveTabIds.add(tb.id);
    }
  }
  const paneByTerm = new Map<string, string>();
  for (const p of allPanes) {
    if (p?.tab) liveTabIds.add(p.tab);
    if (p?.terminal && p?.tab) paneByTerm.set(p.terminal, p.tab);
  }
  if (!liveTabIds.has(tabId)) return 0;

  const termByAddr = new Map<string, Record<string, any>>();
  for (const t of allTerms) {
    if (t?.address) termByAddr.set(t.address, t);
  }
  const agentByAddr = new Map<string, Record<string, any>>();
  for (const a of allAgents) {
    if (a?.address) agentByAddr.set(a.address, a);
  }

  const tabMachine = tabId.includes("/") ? tabId.slice(0, tabId.indexOf("/")) : null;

  const resolveRootTab = (startParent: string, termMachine: string | null): string | null => {
    let cur: string | null = termMachine && !startParent.includes("/") ? `${termMachine}/${startParent}` : startParent;
    const visited = new Set<string>();
    for (let depth = 0; depth < 32 && cur; depth += 1) {
      if (visited.has(cur)) return null;
      visited.add(cur);
      const directTab = paneByTerm.get(cur);
      if (directTab) return liveTabIds.has(directTab) ? directTab : null;
      const parentTerm = termByAddr.get(cur);
      if (!parentTerm) return null;
      if (parentTerm.parent) {
        const nextParent = String(parentTerm.parent);
        cur = termMachine && !nextParent.includes("/") ? `${termMachine}/${nextParent}` : nextParent;
        continue;
      }
      const lblTab = parentTerm.labels?.["herdr.tab"];
      if (typeof lblTab === "string" && lblTab) {
        const scopedTab = termMachine && !lblTab.includes("/") ? `${termMachine}/${lblTab}` : lblTab;
        if (liveTabIds.has(scopedTab)) return scopedTab;
      }
      return null;
    }
    return null;
  };

  let count = 0;
  for (const t of allTerms) {
    if (!t?.address || !t?.parent) continue;
    const termMachine = t.address.includes("/") ? t.address.slice(0, t.address.indexOf("/")) : null;
    if (termMachine !== tabMachine) continue;
    if (t.state === "finished") continue;
    if (
      String(t.reason || "")
        .trim()
        .toLowerCase() === "killed"
    ) {
      continue;
    }
    if (paneByTerm.has(t.address)) continue;
    if (resolveRootTab(String(t.parent), termMachine) !== tabId) continue;
    if (!busyOnly || isLiveTerminalBusyForSettle(t, agentByAddr.get(t.address) || null)) {
      count += 1;
    }
  }
  return count;
}

export function requestSettleThread(
  tabId: string,
  settled = true,
  reason = "manual"
): string | boolean | Promise<boolean> | void {
  if (!settled) return unsettleThread(tabId);
  const view = getSessionView(tabId);
  const viewActiveCount = view?.guards?.settleNeedsCascadeConfirm
    ? Number(view?.guards?.activeChildCount || 0) || (view?.children?.working || 0) + (view?.children?.attention || 0)
    : 0;
  const activeCount = Math.max(countLiveDescendantsFromCore(tabId, { busyOnly: true }), viewActiveCount);
  if (activeCount > 0) {
    return openConfirmDialog({
      title: t("confirm.cascadeSettleTitle"),
      message: t("confirm.cascadeSettleMsg", { n: activeCount }),
      secondaryLabel: t("confirm.leaveRunning"),
      secondaryAction: { type: "settleCascade", tabId, reason, cascade: "keep_children" },
      confirmLabel: t("confirm.stopAndSettle"),
      destructive: true,
      action: { type: "settleCascade", tabId, reason, cascade: "kill_children" },
    });
  }
  return settleThread(tabId, reason);
}

function resolveChildRpcTarget(tabId: string): { machine: string | null; rpcTabId: string } {
  const slash = typeof tabId === "string" ? tabId.indexOf("/") : -1;
  if (slash > 0) {
    const prefixMachine = tabId.slice(0, slash);
    return {
      machine: prefixMachine,
      rpcTabId: wireTabIdForMachine(tabId, prefixMachine),
    };
  }
  const sp = spaces().find((s) => s.tabs?.some((t) => t.id === tabId)) as any;
  const exactSession = lookupSessionView(getState().sessions, tabId);
  const machine = sp?.machine ?? exactSession?.machine ?? exactSession?.snapshot?.machine ?? null;
  const targetKey = exactSession?.id || tabId;
  return {
    machine,
    rpcTabId: wireTabIdForMachine(targetKey, machine),
  };
}

/** The child's address for its thread's daemon, which runs on `threadMachine`. */
function childWireAddress(child: ChildAgentRef, address: string, threadMachine: string | null): string {
  if (child?.wireAddress) return child.wireAddress;
  for (const prefix of [unresolvedChildPrefix(threadMachine), `${threadMachine}/`]) {
    if (threadMachine && address.startsWith(prefix)) return address.slice(prefix.length);
  }
  return address;
}

export async function killChild(
  tabId: string,
  address: string,
  internalOpts: { _delegatedFromUi?: boolean } | null = null
): Promise<boolean> {
  if (!tabId || !address) return false;
  const { machine, rpcTabId } = resolveChildRpcTarget(tabId);
  const child = findSubtabChild(tabId, address);
  const scopedAddress = child?.address ?? remoteScopedTabKey(machine, address);
  if (!internalOpts?._delegatedFromUi && shouldDelegateLifecycleRpcToHeader()) {
    return enqueueDaemonAction({
      kind: "kill_child",
      tabId,
      address: scopedAddress,
      dedupeKey: `kill_child:${tabId}:${scopedAddress}`,
    });
  }
  const wireAddress = childWireAddress(child, scopedAddress, machine);
  return Boolean(await sendDaemonRpc((c) => c.killChild(rpcTabId, wireAddress, resolveDaemonTarget(machine))));
}

/** Working or waiting for the user: stopping it now loses its work. */
export function isSubAgentRunning(child: Pick<ChildAgentView, "status">): boolean {
  return isBusyActivity(child.status);
}

/** Closes a sub-agent's terminal, which ends the agent: asks first while it runs. */
export function stopSubAgent(tabId: string, child: Pick<ChildAgentView, "address" | "status" | "name">): void {
  if (!isSubAgentRunning(child)) {
    void killChild(tabId, child.address);
    return;
  }
  openConfirmDialog({
    title: t("confirm.stopChildTitle"),
    message: t("confirm.stopChildMsg", { title: child.name || child.address }),
    confirmLabel: t("confirm.stopChildBtn"),
    destructive: true,
    action: { type: "stopChild", tabId, address: child.address },
  });
}

export async function detachChild(
  tabId: string,
  address: string,
  spaceId: string | null = null,
  internalOpts: { _delegatedFromUi?: boolean } | null = null
): Promise<boolean> {
  if (!tabId || !address) return false;
  const { machine, rpcTabId } = resolveChildRpcTarget(tabId);
  const child = findSubtabChild(tabId, address);
  const scopedAddress = child?.address ?? remoteScopedTabKey(machine, address);
  if (!internalOpts?._delegatedFromUi && !spaceId) {
    const allSpaces = spaces();
    const parentSpace = allSpaces.find((sp) => sp.tabs?.some((tab) => tab.id === tabId));
    const childSpace = child ? findProjectSpace(child.cwd, child.machine ?? null, allSpaces) : undefined;
    if (childSpace && childSpace.id !== parentSpace?.id) {
      spaceId = childSpace.id;
    } else if (!isUnresolvedChildKey(scopedAddress)) {
      run("terminal.keep", { terminal: scopedAddress, place: "tab" });
      return true;
    }
  }
  if (!internalOpts?._delegatedFromUi && shouldDelegateLifecycleRpcToHeader()) {
    return enqueueDaemonAction({
      kind: "detach_child",
      tabId,
      address: scopedAddress,
      spaceId,
      dedupeKey: `detach_child:${tabId}:${scopedAddress}`,
    });
  }
  const wireAddress = childWireAddress(child, scopedAddress, machine);
  return Boolean(
    await sendDaemonRpc((c) => c.detachChild(rpcTabId, wireAddress, spaceId, resolveDaemonTarget(machine)))
  );
}

export async function reattachThread(
  tabId: string,
  internalOpts: { _delegatedFromUi?: boolean } | null = null
): Promise<boolean> {
  if (!tabId) return false;
  const existing = lookupSessionView(getState().sessions, tabId);
  const metaKey = existing?.id || tabId;
  const machine = getTabMachine(metaKey);
  // herdr-app keeps the selected tab in memory, not in its layout doc. If the child tab is
  // still selected when the daemon drops it from the doc, herdr-app falls back to another tab.
  // Selecting the parent first leaves nothing to fall back from.
  const rawParent = existing?.detachedFromTab;
  const parentKey = typeof rawParent === "string" && rawParent ? remoteScopedTabKey(machine, rawParent) : null;
  if (!internalOpts?._delegatedFromUi && parentKey) selectThread(parentKey);
  if (!internalOpts?._delegatedFromUi && shouldDelegateLifecycleRpcToHeader()) {
    return enqueueDaemonAction({ kind: "reattach_child", tabId, dedupeKey: `reattach_child:${tabId}` });
  }
  let ok = false;
  try {
    ok = Boolean(
      await sendDaemonRpc((c) => c.reattachChild(wireTabIdForMachine(metaKey, machine), resolveDaemonTarget(machine)))
    );
    return ok;
  } finally {
    // The delegated runner also restores: the caller already moved to the parent. Only while
    // focus is still on that parent and the child tab is still open, so a newer selection wins.
    if (
      !ok &&
      parentKey &&
      focused()?.tab === parentKey &&
      spaces().some((sp) => sp.tabs?.some((tb) => tb.id === tabId))
    ) {
      selectThread(tabId);
    }
  }
}

export function snoozeThread(tabId: string, untilMs: number): void {
  noteUserShelfMove(tabId, ["snoozed"]);
  const now = Date.now();
  const existing = lookupSessionView(getState().sessions, tabId);
  const metaKey = existing?.id || tabId;
  const machine = getTabMachine(metaKey);
  if (!isDaemonConnected()) run("tab.settle", { id: tabId });
  enqueueDaemonMutation({
    method: "session.snooze",
    params: {
      ...toRpcTargetParams(resolveDaemonTarget(machine)),
      tab_id: wireTabIdForMachine(metaKey, machine),
      until_ms: untilMs,
    },
    threadKey: metaKey,
    intent: { kind: "snooze", untilMs },
    dedupeKey: `snooze:${metaKey}`,
    patch: {
      shelf: "snoozed",
      snoozedUntil: untilMs,
      snoozedAt: now,
      wake: null,
      settledAt: null,
      settledWhileWorking: false,
      pinnedAt: null,
    },
  });
}

export function wakeThread(
  tabId: string,
  opts: { _delegatedFromUi?: boolean } | null = null
): boolean | Promise<boolean> {
  noteUserShelfMove(tabId, LIVE_SECS, ["snoozed"]);
  const delegatedFromUi = Boolean(opts?._delegatedFromUi);
  const existing = lookupSessionView(getState().sessions, tabId);
  const metaKey = existing?.id || tabId;
  const machine = getTabMachine(metaKey);
  const ms = getMachineSettings(machine);
  const shouldResume = Boolean(isRawSessionUnloaded(metaKey, existing) && ms.autoResumeOnUnsettle);
  if (!isDaemonConnected()) run("tab.unsettle", { id: tabId });
  const target = resolveDaemonTarget(machine);
  const wireId = wireTabIdForMachine(metaKey, machine);
  return dispatchCompoundShelfTransition({
    tabId,
    shouldResume,
    actionName: "wake",
    delegatedFromUi,
    outboxMethod: "session.wake",
    outboxParams: { ...toRpcTargetParams(target), tab_id: wireId },
    intent: { kind: "wake" },
    dedupeKey: `snooze:${metaKey}`,
    patch: {
      shelf: "active",
      snoozedUntil: null,
      snoozedAt: null,
      wake: null,
      settledAt: null,
      settledReason: null,
      settledWhileWorking: false,
    },
  });
}

export function dismissWoke(tabId: string): void {
  noteUserShelfMove(tabId, ["pinned", "active", "working"], ["attn"]);
  const existing = lookupSessionView(getState().sessions, tabId);
  const metaKey = existing?.id || tabId;
  const machine = getTabMachine(metaKey);
  enqueueDaemonMutation({
    method: "session.dismiss_woke",
    params: { ...toRpcTargetParams(resolveDaemonTarget(machine)), tab_id: wireTabIdForMachine(metaKey, machine) },
    threadKey: metaKey,
    intent: { kind: "dismiss_woke" },
    dedupeKey: `dismiss_woke:${metaKey}`,
    patch: { wake: null },
  });
}

export function awaitChildrenThread(tabId: string, awaiting = true): void {
  noteUserShelfMove(tabId, awaiting ? ["working"] : ["active"], awaiting ? ["active", "attn"] : ["working"]);
  const existing = lookupSessionView(getState().sessions, tabId);
  const metaKey = existing?.id || tabId;
  const machine = getTabMachine(metaKey);
  enqueueDaemonMutation({
    method: "session.await_children",
    params: {
      ...toRpcTargetParams(resolveDaemonTarget(machine)),
      tab_id: wireTabIdForMachine(metaKey, machine),
      awaiting,
    },
    threadKey: metaKey,
    intent: { kind: "await_children", awaiting },
    dedupeKey: `await_children:${metaKey}`,
    patch: { awaitingChildrenSince: awaiting ? Date.now() : null, isWorkingEffective: awaiting },
  });
}

export function markUnread(tabId: string, unread = true): void {
  // Mark unread moves a row into Needs attention only from a live section, not out of a snooze.
  if (unread) noteUserShelfMove(tabId, ["attn"], ["pinned", "active", "working"]);
  else noteUserShelfMove(tabId, ["pinned", "active", "working"], ["attn"]);
  const existing = lookupSessionView(getState().sessions, tabId);
  const metaKey = existing?.id || tabId;
  const machine = getTabMachine(metaKey);
  const nextSeenTurn = !unread ? existing?.lastTurn || 0 : undefined;
  enqueueDaemonMutation({
    method: "session.mark_unread",
    params: {
      ...toRpcTargetParams(resolveDaemonTarget(machine)),
      tab_id: wireTabIdForMachine(metaKey, machine),
      unread,
    },
    threadKey: metaKey,
    intent: { kind: "mark_unread", unread, ...(nextSeenTurn !== undefined ? { seenTurn: nextSeenTurn } : {}) },
    dedupeKey: `mark_unread:${metaKey}`,
    patch: unread
      ? { unread: true }
      : { unread: false, ...(nextSeenTurn !== undefined ? { seenTurn: nextSeenTurn } : {}) },
  });
}

export function archiveThread(tabId: string, skipConfirm = false, { toast = true }: { toast?: boolean } = {}): void {
  const s = getSettings();
  const liveWorking = panes().some((p) => p.tab === tabId && (p.status === "working" || p.status === "blocked"));
  if (liveWorking) {
    notify({ title: t("notify.cannotArchiveTitle"), body: t("notify.cannotArchiveBody"), level: "warning" });
    return;
  }
  const existing = lookupSessionView(getState().sessions, tabId);
  if (existing?.guards?.canArchive === false || countLiveDescendantsFromCore(tabId, { busyOnly: false }) > 0) {
    notify({ title: t("notify.cannotArchiveTitle"), body: t("notify.cannotArchiveChildrenBody"), level: "warning" });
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
  const metaKey = existing?.id || tabId;
  const machine = getTabMachine(metaKey);
  const now = Date.now();
  const nextSettledAt = existing?.settledAt || now;
  const nextSeenTurn = Math.max(existing?.seenTurn || 0, existing?.lastTurn || 0);
  enqueueDaemonMutation({
    method: "session.archive",
    params: {
      ...toRpcTargetParams(resolveDaemonTarget(machine)),
      tab_id: wireTabIdForMachine(metaKey, machine),
      archived: true,
    },
    threadKey: metaKey,
    intent: { kind: "archive", archived: true },
    dedupeKey: `archive:${metaKey}`,
    patch: {
      shelf: "archived",
      archivedAt: now,
      settledAt: nextSettledAt,
      unread: false,
      seenTurn: nextSeenTurn,
      pinnedAt: null,
      snoozedUntil: null,
      wake: null,
    },
    ...(toast ? { archivedTitle: threadLabel(tabId, existing) } : {}),
  });
}

/** The name a message uses for a thread: its title, the name given to its tab, or "Thread". */
function threadLabel(tabId: string, session: SessionView | null | undefined): string {
  if (session?.title) return session.title;
  for (const sp of spaces()) {
    const tab = sp.tabs?.find((tb) => tb.id === tabId);
    if (tab) return tab.named && tab.name ? tab.name : t("common.thread");
  }
  return t("common.thread");
}

export function unarchiveThread(
  tabId: string,
  opts: { _delegatedFromUi?: boolean } | null = null
): boolean | Promise<boolean> {
  const delegatedFromUi = Boolean(opts?._delegatedFromUi);
  const existing = lookupSessionView(getState().sessions, tabId);
  const metaKey = existing?.id || tabId;
  const machine = getTabMachine(metaKey);
  const ms = getMachineSettings(machine);
  const tabInSpaces = spaces().some((sp) => sp.tabs?.some((tb) => tb.id === tabId || tb.id === metaKey));
  const shouldResume = Boolean((isRawSessionUnloaded(metaKey, existing) || !tabInSpaces) && ms.autoResumeOnUnsettle);
  if (!isDaemonConnected()) run("tab.unsettle", { id: tabId });
  const target = resolveDaemonTarget(machine);
  const wireId = wireTabIdForMachine(metaKey, machine);
  return dispatchCompoundShelfTransition({
    tabId,
    shouldResume,
    actionName: "unarchive",
    delegatedFromUi,
    outboxMethod: "session.archive",
    outboxParams: { ...toRpcTargetParams(target), tab_id: wireId, archived: false },
    intent: { kind: "archive", archived: false },
    dedupeKey: `archive:${metaKey}`,
    patch: { shelf: "active", archivedAt: null, settledAt: null },
  });
}

export async function deleteThread(
  tabId: string,
  skipConfirm = false,
  internalOpts: { _delegatedFromUi?: boolean } | null = null
): Promise<boolean> {
  const s = getSettings();
  if (s.confirmThreadDelete && !skipConfirm) {
    openConfirmDialog({
      title: t("confirm.deleteTitle"),
      subject: deleteSubject(tabId),
      message: t("archive.deleteOneMessage"),
      note: worktreeDeleteNote([tabId]),
      confirmLabel: t("common.delete"),
      destructive: true,
      action: { type: "delete", tabId },
    });
    return false;
  }
  const st = getState();
  const m = lookupSessionView(st.sessions, tabId);
  const spaceObj = spaces().find((sp) => sp.tabs?.some((t) => t.id === tabId)) as any;
  const machine: string | null = spaceObj?.machine ?? m?.machine ?? m?.snapshot?.machine ?? null;
  const termIds = panes()
    .filter((p) => p.tab === tabId && p.terminal)
    .map((p) => p.terminal)
    .filter((id): id is string => Boolean(id));
  clearFocusRetain(tabId);
  if (m?.id && m.id !== tabId) clearFocusRetain(m.id);
  if (!internalOpts?._delegatedFromUi && shouldDelegateLifecycleRpcToHeader()) {
    markKeepDocWrite({ machine });
    enqueueDaemonAction({ kind: "delete", dedupeKey: `delete:${m?.id || tabId}`, tabId });
    return true;
  }
  let daemonHandled = false;
  markKeepDocWrite({ machine });
  try {
    const res = (await sendDaemonRpc(
      (c) => c.deleteSession(wireTabIdForMachine(tabId, machine), resolveDaemonTarget(machine)),
      { directAsync: true } as any
    )) as Record<string, any> | null;
    if (res && typeof res === "object") {
      markKeepDocWrite({ machine });
      daemonHandled = true;
    }
  } catch (err: any) {
    const code = err?.code || "";
    const offline = code === "daemon_offline" || code === "connect_failed" || code === "disconnected";
    if (!offline || err?.notSent !== true) {
      // A delete that may have reached the daemon is not repeated locally: closing the space now could
      // take a tab opened meanwhile. The snapshot shows whether it ran.
      if (!(typeof checking === "function" && checking())) {
        showToast(offline ? t("toast.resultUnknown") : formatDaemonError(err, machine));
      }
      if (offline && _daemonSyncOwner) syncSnapshotFromDaemon().catch(() => {});
      return false;
    }
  }
  if (!daemonHandled) {
    if (spaceObj && spaceObj.tabs.length <= 1) {
      run("space.close", { id: spaceObj.id, confirmed: true });
    } else {
      run("tab.close", { id: tabId, confirmed: true });
    }
    for (const tid of termIds) {
      await hc(["kill", tid]).catch(() => {});
      await hc(["rm", tid]).catch(() => {});
    }
  }
  endActionFlightMatching((entry) => actionMatchesTab(entry, tabId, m?.id || tabId));
  mutateUi((u) => {
    if (u.viewingSettledTab === tabId) u.viewingSettledTab = null;
  });
  mutateState((draft) => {
    delete draft.sessions[tabId];
    if (m?.id && m.id !== tabId) delete draft.sessions[m.id];
  });
  _pendingDeletedTabs.add(tabId);
  if (m?.id && m.id !== tabId) _pendingDeletedTabs.add(m.id);
  publishPendingDeletedTabs();
  return true;
}

const THREAD_ORDER_KEY = "keep.sidebarThreads";

interface ThreadOrder {
  /** Every thread the sidebar lists, including rows inside collapsed groups and shelves. */
  all: string[];
  /** The rows on screen, which number keys count. */
  shown: string[];
}

/** keep-sidebar publishes its threads, top to bottom, so thread navigation follows the list on screen. */
export function publishThreadOrder(order: ThreadOrder): void {
  const prev = shared(THREAD_ORDER_KEY) as ThreadOrder | null | undefined;
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((id, i) => id === b[i]);
  if (prev && same(prev.all, order.all) && same(prev.shown, order.shown)) return;
  setShared(THREAD_ORDER_KEY, order);
}

/**
 * Threads in sidebar order. A hidden sidebar stops publishing, so its last order is kept and
 * threads opened since then go to the end.
 */
export function navigableThreadIds(list: keyof ThreadOrder = "all"): string[] {
  const st = getState();
  const open = frameSpaces()
    .flatMap((sp) => (sp.tabs || []) as Array<{ id: string }>)
    .map((tab) => tab.id)
    .filter((id) => !isTabPendingDeletion(id));
  const openSet = new Set(open);
  const order = shared(THREAD_ORDER_KEY) as ThreadOrder | null | undefined;
  const listed = (order?.[list] || []).filter((id) => openSet.has(id));
  if (!isSidebarHidden() || st.ui?.projectFilter) return listed;
  const known = new Set(order?.all);
  return [
    ...listed,
    ...open.filter((id) => {
      const shelf = lookupSessionView(st.sessions, id)?.shelf || "active";
      return !known.has(id) && (shelf === "active" || shelf === "pinned");
    }),
  ];
}

export function stepThread(delta: 1 | -1): void {
  const ids = navigableThreadIds();
  if (ids.length === 0) return;
  const current = resolveFocusedTab().tabId;
  const at = current ? ids.indexOf(current) : -1;
  const next = at < 0 ? (delta > 0 ? 0 : ids.length - 1) : (at + delta + ids.length) % ids.length;
  if (ids[next] !== current || isProjectHomeOpen(getState())) selectThread(ids[next]);
}

/** Threads that need an answer in every project, whatever the sidebar shows, and the next one after the current thread. */
export function nextWaitingThread(): { waiting: number; target: string | null } {
  const state = getState();
  const current = frameFocused()?.tab;
  let waiting = 0;
  let next: string | null = null;
  let first: string | null = null;
  let pastCurrent = !current;
  // Only tasks requiring attention belong here. Unread completions
  // remain in the inbox and must not interrupt the next action.
  for (const space of frameSpaces()) {
    for (const tab of space.tabs || []) {
      const session = lookupSessionView(state.sessions, tab.id);
      if (session?.shelf !== "archived" && session?.primaryAttention?.elevatesInActive) {
        waiting++;
        if (tab.id !== current) {
          first ??= tab.id;
          if (pastCurrent) next ??= tab.id;
        }
      }
      if (tab.id === current) pastCurrent = true;
    }
  }
  return { waiting, target: next ?? first };
}

/** Opens the next thread that needs an answer, dropping a project filter that hides it. */
export function openNextWaitingThread(): void {
  const { target } = nextWaitingThread();
  if (!target) return;
  if (getState().ui.projectFilter) {
    const order = shared(THREAD_ORDER_KEY) as ThreadOrder | null | undefined;
    if (!order?.all.includes(target)) setUi({ projectFilter: null });
  }
  selectThread(target);
}

/** The button that opens the next waiting thread, or null when none waits elsewhere. It names what
 *  it counts if the words fit in `room`. */
export function renderNextWaitingPill(
  c: ThemePalette,
  { id, room = 0 }: { id: string; room?: number }
): Element | null {
  const { waiting, target } = nextWaitingThread();
  if (!target) return null;
  const label = t("sideHead.nextWaiting", { n: waiting });
  const key = buildShortcutMap()("keep-header.next_waiting");
  const tip = t("sideHead.nextWaitingTip");
  return zedPill(c, {
    id,
    icon: "arrow-down",
    label: estimateTextW(label, UI.fsSub) * 1.03 <= room ? label : `${waiting}`,
    tone:
      resolveSessionAttentionTone(lookupSessionView(getState().sessions, target), { includeUnread: false }) ??
      "blocked",
    fontWeight: "semibold",
    tooltip: key ? `${tip} (${key})` : tip,
    onClick: () => openNextWaitingThread(),
  });
}

/** The current thread's top tabs in header order: main terminal, sub-threads, files, split files. */
function threadTopTabs(): Array<{ active: boolean; open: () => void }> {
  const st = getState();
  const f = focused() as Record<string, any> | null;
  const { tabId } = resolveFocusedTab(f);
  if (!tabId || isProjectHomeOpen(st)) return [];
  const stage = getThreadFileStage(tabId);
  const onFile = stage.mode !== "terminal_full" && stage.focus === "files";
  const shown = typeof f?.shown === "string" && f.shown ? f.shown : null;
  const openTerminal = (address: string | null) => () => {
    if (stage.mode === "file_full") setFileStageMode(tabId, "terminal_full");
    else setFileStageFocus(tabId, "terminal");
    showSubAgent(tabId, address);
  };
  const children: Array<{ address: string }> = applySubtabOrder(tabId, resolveSubtabChildren(tabId, st));
  const inSplit = (file: OpenFileTab) =>
    stage.mode === "split" && stage.splitFiles.includes(fileTabKey(file.path, file.machine));
  const activeFile = !onFile
    ? ""
    : stage.mode === "split" && stage.activeSplitPath
      ? fileTabKey(stage.activeSplitPath, stage.activeSplitMachine)
      : fileTabKey(stage.activePath || "", stage.activeMachine);
  return [
    { active: !onFile && !shown, open: openTerminal(null) },
    ...children.map((child) => ({
      active: !onFile && child.address === shown,
      open: openTerminal(child.address),
    })),
    ...[...stage.files.filter((file) => !inSplit(file)), ...stage.files.filter(inSplit)].map((file) => ({
      active: fileTabKey(file.path, file.machine) === activeFile,
      open: () => {
        activateFileTab(tabId, file.path, file.machine);
      },
    })),
  ];
}

export function stepTopTab(delta: 1 | -1): void {
  const tabs = threadTopTabs();
  if (tabs.length < 2) return;
  const at = Math.max(
    0,
    tabs.findIndex((tab) => tab.active)
  );
  tabs[(at + delta + tabs.length) % tabs.length].open();
}

const NAVIGATION_COMMANDS: Record<string, (cx: KeepCx | null) => void> = {
  next_thread: () => stepThread(1),
  prev_thread: () => stepThread(-1),
  next_tab: () => stepTopTab(1),
  prev_tab: () => stepTopTab(-1),
  next_waiting: () => openNextWaitingThread(),
  search_threads: (cx) => {
    if (isSidebarHidden()) toggleLeftSidebar(cx);
    run("keep-sidebar.focus_search");
  },
};

/** Runs a keyboard navigation command; false when `cmd` is not one. */
export function runNavigationCommand(cmd: string, cx: KeepCx | null = null): boolean {
  const nth = /^select_(thread|tab)_([1-9])$/.exec(cmd);
  const command = NAVIGATION_COMMANDS[cmd];
  if (!nth && !command) return false;
  const dialogs = Object.keys((shared(OPEN_DIALOGS_KEY) as Record<string, string> | null) || {});
  if (dialogs.length > 0) {
    // The new thread dialog picks an agent with the same number keys, unless another dialog covers it.
    if (nth && dialogs.length === 1 && dialogs[0] === "keep-new-thread") run(`keep-new-thread.quick_agent_${nth[2]}`);
  } else if (!nth) {
    command(cx);
  } else {
    const index = Number(nth[2]) - 1;
    if (nth[1] === "tab") threadTopTabs()[index]?.open();
    else {
      const open = navigableThreadIds("shown");
      // Number keys count the rows on screen, including one whose tab is missing while it unloads.
      const rows = isSidebarHidden() ? open : (shared(THREAD_ORDER_KEY) as ThreadOrder | null)?.shown || [];
      const id = rows[index];
      if (id && open.includes(id)) selectThread(id);
    }
  }
  return true;
}

export function selectThread(tabId: string): void {
  const st = getState();
  if (st.ui?.projectHomeKey) {
    _homeOpenedFocusTab = undefined;
    setUi({ projectHomeKey: null, projectHomeBindingKey: null, projectHomePrevTabId: null });
    selectWorkStage();
    if (_projectHomeHidPanel) {
      _projectHomeHidPanel = false;
      run("layout.show", { id: "panel" });
    }
  }
  const sess = lookupSessionView(st.sessions, tabId);
  const nextViewing = sess?.shelf === "settled" ? tabId : null;
  if ((st.ui?.viewingSettledTab || null) !== nextViewing) {
    setUi({ viewingSettledTab: nextViewing });
  }
  if (!(typeof checking === "function" && checking())) {
    setShared("keep.lastUserSelect", { tabId, at: Date.now() });
    const curRetain = shared("keep.focusRetain") as { tabId?: string } | null | undefined;
    if (curRetain?.tabId && curRetain.tabId !== tabId) {
      clearFocusRetain();
    }
  }
  run("tab.select", { id: tabId });
  markTabSeen(tabId);
}

// =========================================================================
// Memory Unload & Exact Session Resume
// =========================================================================

export async function unloadThread(
  tabId: string,
  forceAllowActive = false,
  internalOpts: { _delegatedFromUi?: boolean } | null = null
): Promise<boolean> {
  const delegatedFromUi = Boolean(internalOpts?._delegatedFromUi);
  const st = getState();
  const sess = lookupSessionView(st.sessions, tabId);
  const metaKey = sess?.id || tabId;
  const tabPanes = panes().filter((p) => p.tab === tabId);
  const termPanes = tabPanes.filter((p) => p.terminal);
  const endUnloadFlight = (): void => {
    endActionFlightMatching(
      (entry) => !entry.phase && entry.kind === "unload" && actionMatchesTab(entry, tabId, metaKey)
    );
  };
  if (termPanes.length === 0) {
    if (delegatedFromUi) endUnloadFlight();
    return false;
  }
  if (!delegatedFromUi && hasVisibleAction("unload", tabId, metaKey)) return false;

  const termMap = new Map(terminals().map((t) => [t.address, t]));
  for (const p of termPanes) {
    const { status: s } = pickHighestStatus([p], termMap, null, null);
    if (isBusyActivity(s)) {
      if (delegatedFromUi) endUnloadFlight();
      return false;
    }
  }

  const spaceObj = spaces().find((sp) => sp.tabs?.some((t) => t.id === tabId)) as any;
  const machine: string | null = spaceObj?.machine ?? sess?.machine ?? sess?.snapshot?.machine ?? null;
  if (typeof checking === "function" && checking()) {
    if (delegatedFromUi) endUnloadFlight();
    return false;
  }
  if (!isDaemonConnected()) {
    if (delegatedFromUi) endUnloadFlight();
    showToast(t("toast.daemonDisconnected", { host: getLocalHostLabel() }));
    return false;
  }

  if (focused()?.tab === tabId || shouldRetainFocusForTransition(tabId, focused())) {
    armFocusRetain(tabId, "unload");
  }
  markKeepDocWrite({ machine });
  const entry = { kind: "unload", dedupeKey: `unload:${metaKey}`, tabId, metaKey, machine, forceAllowActive };
  if (!delegatedFromUi && shouldDelegateLifecycleRpcToHeader()) return enqueueDaemonAction(entry);

  const res = await callLifecycleMutation(
    entry,
    "session.unload",
    {
      ...toRpcTargetParams(resolveDaemonTarget(machine)),
      tab_id: wireTabIdForMachine(metaKey, machine),
      force: forceAllowActive,
    },
    delegatedFromUi
  );
  if (res && typeof res === "object" && "unloaded" in res) {
    markKeepDocWrite({ machine });
    if (res.session && typeof res.session === "object")
      applyLifecycleSession(metaKey, machine, res.session as SessionView);
    if (!res.unloaded) {
      clearFocusRetain(tabId);
      const view = getSessionView(tabId);
      const hasLiveChildren =
        view?.guards?.archiveBlockedReason === "children_active" ||
        view?.children?.items?.some((child: ChildAgentRef) => child && child.termState !== "finished");
      notify({
        title: t("notify.cannotUnloadTitle"),
        body: hasLiveChildren ? t("notify.cannotUnloadChildrenBody") : undefined,
        level: "warning",
      });
    }
    sweepUiFlightHints();
    syncHostChrome();
    return Boolean(res.unloaded);
  }
  clearFocusRetain(tabId);
  return false;
}

export async function resumeThread(
  tabId: string,
  fallbackSnapshot: Partial<DormantSnapshot> | null = null,
  opts: Record<string, any> | null = null
): Promise<boolean> {
  const delegatedFromUi = Boolean(opts?._delegatedFromUi);
  const cleanWireOpts: Record<string, boolean> = {};
  for (const key of ["unsettle", "unarchive", "wake", "pin"]) {
    if (typeof opts?.[key] === "boolean") cleanWireOpts[key] = opts[key];
  }
  const st = getState();
  const sess = lookupSessionView(st.sessions, tabId);
  const metaKey = sess?.id || tabId;
  const tabPanes = panes().filter((p) => p.tab === tabId || normalizeTabId(p.tab) === normalizeTabId(tabId));
  const termMap = new Map(terminals().map((t) => [t.address, t]));
  const hasLiveTerm = tabPanes.some((p) => p.terminal && termMap.get(p.terminal)?.state !== "finished");
  if (
    hasLiveTerm &&
    !cleanWireOpts?.unsettle &&
    !cleanWireOpts?.unarchive &&
    !cleanWireOpts?.wake &&
    !cleanWireOpts?.pin
  ) {
    if (delegatedFromUi) clearResumingEntry(tabId, metaKey);
    return false;
  }
  if (!delegatedFromUi && hasVisibleAction("resume", tabId, metaKey)) return false;

  const spFallback = spaces().find((sp) =>
    sp.tabs?.some((tb) => tb.id === tabId || normalizeTabId(tb.id) === normalizeTabId(tabId))
  ) as any;
  const machine: string | null =
    sess?.machine ?? sess?.snapshot?.machine ?? fallbackSnapshot?.machine ?? spFallback?.machine ?? null;
  const sSnap = sess?.snapshot;
  const fb = fallbackSnapshot;
  const mergedSnapshot = {
    ...(fb || {}),
    ...(sSnap || {}),
    tabId: sSnap?.tabId || fb?.tabId || wireTabIdForMachine(metaKey, machine),
    agent: sSnap?.agent || fb?.agent || "",
    cwd: sSnap?.cwd || fb?.cwd || spFallback?.folder || "",
    machine,
    branch: sSnap?.branch || fb?.branch || spFallback?.branch || null,
    transcriptId: sSnap?.transcriptId || fb?.transcriptId || "",
    pendingTranscriptId: sSnap?.pendingTranscriptId || fb?.pendingTranscriptId || null,
    transcriptFile: sSnap?.transcriptFile || fb?.transcriptFile || "",
    transcriptFileExists: Boolean(sSnap?.transcriptFileExists || fb?.transcriptFileExists),
    isScratch: Boolean(sSnap?.isScratch || fb?.isScratch),
    title: sSnap?.title || sess?.title || fb?.title || spFallback?.name || "Thread",
    capturedAt: Number(sSnap?.capturedAt) || Number(fb?.capturedAt) || 0,
  };
  const dormant = tabPanes.find((p) => p.mod === "keep-dormant" || p.mod === "t3-dormant") || tabPanes[0] || null;

  if (typeof checking === "function" && checking()) return false;
  if (!isDaemonConnected()) {
    if (delegatedFromUi) clearResumingEntry(tabId, metaKey);
    showToast(t("toast.daemonDisconnected", { host: getLocalHostLabel() }));
    return false;
  }

  if (focused()?.tab === tabId || shouldRetainFocusForTransition(tabId, focused())) {
    armFocusRetain(tabId, "resume");
  }
  markKeepDocWrite({ machine });
  const entry = {
    kind: "resume",
    dedupeKey: `resume:${metaKey}`,
    tabId,
    metaKey,
    machine,
    fallbackSnapshot: mergedSnapshot,
    opts: cleanWireOpts,
    dormantPane: dormant?.pane ?? null,
  };
  if (!delegatedFromUi && shouldDelegateLifecycleRpcToHeader()) return enqueueDaemonAction(entry);

  const res = await callLifecycleMutation(
    entry,
    "session.resume",
    {
      ...toRpcTargetParams(resolveDaemonTarget(machine)),
      tab_id: wireTabIdForMachine(metaKey, machine),
      fallback_snapshot: mergedSnapshot,
      ...cleanWireOpts,
    },
    delegatedFromUi
  );
  if (res?.session && typeof res.session === "object") {
    applyLifecycleSession(metaKey, machine, res.session as SessionView);
  }
  if (!res || res.resumed === false) {
    clearFocusRetain(tabId);
    return false;
  }
  markKeepDocWrite({ machine });
  sweepUiFlightHints();
  syncHostChrome();
  return Boolean(res.resumed ?? true);
}

export async function runStorageCleanup({
  force = false,
  machine = null,
}: {
  force?: boolean;
  machine?: string | null;
} = {}): Promise<void> {
  if (typeof checking === "function" && checking()) return;
  const st = getState();
  const mk = normalizeMachineKey(machine);
  const isRemote = Boolean(machine && machine !== "local");
  const curClean = isRemote ? st.cleanupByMachine?.[mk] || {} : st.cleanup;
  if (curClean?.running) return;
  const target = resolveDaemonTarget(machine);
  mutateState((draft) => {
    const prev = isRemote ? draft.cleanupByMachine?.[mk] || {} : draft.cleanup || {};
    draft.cleanupByMachine = { ...(draft.cleanupByMachine || {}), [mk]: { ...prev, running: true } };
    if (!isRemote) draft.cleanup = { ...(draft.cleanup || {}), running: true };
  });
  try {
    const res = (await sendDaemonRpc((c) => c.runCleanup(force, target))) as Record<string, any> | null;
    mutateState((draft) => {
      const prev = isRemote ? draft.cleanupByMachine?.[mk] || {} : draft.cleanup || {};
      const nextClean = res && typeof res === "object" ? { ...res, running: false } : { ...prev, running: false };
      draft.cleanupByMachine = { ...(draft.cleanupByMachine || {}), [mk]: nextClean };
      if (!isRemote) draft.cleanup = { ...nextClean };
    });
  } catch {
    mutateState((draft) => {
      const prev = isRemote ? draft.cleanupByMachine?.[mk] || {} : draft.cleanup || {};
      draft.cleanupByMachine = { ...(draft.cleanupByMachine || {}), [mk]: { ...prev, running: false } };
      if (!isRemote) draft.cleanup = { ...(draft.cleanup || {}), running: false };
    });
  }
}

export async function refreshGitInfo(
  folder: string | null | undefined,
  on: string | null = null,
  { force = false, deferCommit = false }: { force?: boolean; deferCommit?: boolean } = {}
): Promise<Record<string, any> | null> {
  if (!folder || (typeof checking === "function" && checking())) return null;
  if (on && machines().find((m) => m.name === on)?.layout === "unavailable") return null;
  const k = locKey(on, folder);
  const cached = getState().gitCache?.[k];
  const now = Date.now();
  if (!force && cached && now - cached.checkedAt < 15000) return cached;
  const beforeAt = cached?.checkedAt || 0;
  try {
    const rpcRes = (await sendDaemonRpc((c) => c.refreshGit([folder], force, resolveDaemonTarget(on)))) as Record<
      string,
      any
    > | null;
    let fresh = getState().gitCache?.[k];
    if ((!fresh || (fresh.checkedAt || 0) <= beforeAt) && Array.isArray(rpcRes?.git)) {
      const matched = rpcRes.git.find((rec: any) => rec?.cwd === folder);
      if (matched) {
        fresh = { ...matched, machine: on ?? matched.machine ?? null };
        if (!deferCommit) {
          mutateState((d) => {
            if (!d.gitCache) d.gitCache = {};
            d.gitCache[k] = fresh;
          });
        }
      }
    }
    if (!fresh || (fresh.checkedAt || 0) <= beforeAt) {
      const snapRes = (await sendDaemonRpc((c) =>
        c.getSnapshot(resolveDaemonTarget(on) || { targetCore: "local" })
      ).catch(() => null)) as Record<string, any> | null;
      const rawMap = snapRes?.snapshot?.git_cache || snapRes?.machines?.[snapRes?.local_core_id]?.git_cache || {};
      for (const rec of Object.values(rawMap as Record<string, any>)) {
        if (rec?.cwd === folder) {
          fresh = { ...rec, machine: on ?? rec.machine ?? null };
          break;
        }
      }
      if (fresh && !deferCommit) {
        mutateState((d) => {
          if (!d.gitCache) d.gitCache = {};
          d.gitCache[k] = fresh;
        });
      }
    }
    return fresh || cached || null;
  } catch {
    return cached || null;
  }
}

export function isBlockingBannerKind(kind: string | null | undefined): boolean {
  return kind === "unauthorized" || kind === "incompatible" || kind === "disconnected" || kind === "peer_problem";
}

export function syncHostChrome(
  stArg: KeepState | null = null,
  focusArg: Record<string, any> | null = null,
  spacesArg: any[] | null = null,
  panesArg: any[] | null = null,
  termsArg: any[] | null = null
): {
  workingCount: number;
  blockedCount: number;
  bannerNeeded: boolean;
  suppressMarkSeen: boolean;
  focusActive: boolean;
} {
  const nextState = stArg || getState();
  const activeFocused = focusArg || focused();
  const allSpaces = spacesArg || spaces();
  const focusRes = reconcileFocusRetain(nextState, activeFocused, allSpaces, panesArg, termsArg);
  const bannerModel = resolveBannerViewModel(nextState, activeFocused, allSpaces, panesArg);
  const blockingBannerNeeded = Boolean(bannerModel.visible && isBlockingBannerKind(bannerModel.kind));
  const bannerNeeded = blockingBannerNeeded;
  const lTree = layout() as Record<string, any> | null | undefined;
  const gChrome = globalThis as Record<string, any>;
  // Never call layout.show/hide on sub-tabs or banner; critical blocking alerts use frameless window overlay!
  const hb = shared(HEADER_BOUNDS_KEY) as { x?: number; y?: number; width?: number; height?: number } | null;
  const bannerZoom = hostZoom();
  const wantBannerSig = blockingBannerNeeded
    ? `${bannerModel.kind}:${bannerModel.problemPeer?.name || ""}:${bannerModel.problemPeer?.state || ""}:${Math.round(hb?.x || 312)}:${Math.round(hb?.y || UI.barH)}:${Math.round(hb?.width || 960)}:${bannerZoom}`
    : "";
  if (!checking() && wantBannerSig !== (gChrome.__keepLastBannerOverlaySig || "")) {
    gChrome.__keepLastBannerOverlaySig = wantBannerSig;
    if (gChrome.__keepBannerOverlayId) {
      closeOverlay(gChrome.__keepBannerOverlayId);
      gChrome.__keepBannerOverlayId = null;
    }
    if (blockingBannerNeeded) {
      const z = bannerZoom;
      gChrome.__keepBannerOverlayId = openOverlay({
        mod: "keep-banner",
        kind: "popup",
        frame: "none",
        width: Math.max(320, Math.round(hb?.width ?? 960)),
        height: UI.dlgFootH,
        at: {
          x: Math.round((hb?.x ?? 312) * z),
          y: Math.round((hb?.y ?? UI.barH) * z),
        },
      });
    }
  }
  let homeOpen = Boolean(nextState.ui?.projectHomeKey);
  const { tabId: activeTabId } = resolveFocusedTab(activeFocused, allSpaces);
  if (!homeOpen) {
    _homeOpenedFocusTab = undefined;
  } else {
    const homeProjCheck = findUnifiedProjectByKey(nextState.ui?.projectHomeKey, nextState, allSpaces, getSettings());
    const tabChangedExternally =
      _homeOpenedFocusTab !== undefined && Boolean(activeTabId) && activeTabId !== _homeOpenedFocusTab;
    if (!homeProjCheck || tabChangedExternally) {
      homeOpen = false;
      _homeOpenedFocusTab = undefined;
      setUi({
        projectHomeKey: null,
        projectHomeBindingKey: null,
        projectHomePrevTabId: null,
      });
      if (_projectHomeHidPanel) {
        _projectHomeHidPanel = false;
        run("layout.show", { id: "panel" });
      }
    }
  }
  const liveTabIds: string[] = [];
  for (const sp of allSpaces) {
    if (!Array.isArray(sp?.tabs)) continue;
    for (const tb of sp.tabs) {
      if (tb?.id) liveTabIds.push(tb.id);
    }
  }
  if (liveTabIds.length > 0 && !checking()) {
    pruneDeadFileStages(liveTabIds);
  }

  const fsStage = activeTabId ? getThreadFileStage(activeTabId) : emptyThreadFileStage();
  const hasOpenFiles = fsStage.files.length > 0;
  const effStageMode = !homeOpen && hasOpenFiles ? fsStage.mode : "terminal_full";
  const effSplitAxis = fsStage.splitAxis === "col" ? "col" : "row";

  const workStageNode = findLayoutNode(lTree?.root || lTree, "work-stage");
  if (workStageNode) {
    const wantTerminalColHidden = effStageMode === "file_full";
    const wantFileRightHidden = !(effStageMode === "file_full" || (effStageMode === "split" && effSplitAxis === "row"));
    const wantFileBottomHidden = !(effStageMode === "split" && effSplitAxis === "col");

    const termColNode = findLayoutNode(workStageNode, "terminal-col");
    if (termColNode) {
      if (wantTerminalColHidden && !termColNode.hidden) run("layout.hide", { id: "terminal-col" });
      else if (!wantTerminalColHidden && termColNode.hidden) run("layout.show", { id: "terminal-col" });
    }
    const fileRightNode = findLayoutNode(workStageNode, "file-stage");
    if (fileRightNode) {
      if (wantFileRightHidden && !fileRightNode.hidden) run("layout.hide", { id: "file-stage" });
      else if (!wantFileRightHidden && fileRightNode.hidden) run("layout.show", { id: "file-stage" });
    }
    const fileBottomNode = findLayoutNode(workStageNode, "file-stage-bottom");
    if (fileBottomNode) {
      if (wantFileBottomHidden && !fileBottomNode.hidden) run("layout.hide", { id: "file-stage-bottom" });
      else if (!wantFileBottomHidden && fileBottomNode.hidden) run("layout.show", { id: "file-stage-bottom" });
    }
  }

  // Neither sub-tabs nor banner ever toggles layout hidden/shown (preventing automatic PTY resizes / SIGWINCH).
  const workContentNode = findLayoutNode(lTree?.root || lTree, "work-content");
  if (workContentNode) {
    const desiredWorkChild = homeOpen ? "project-home" : workStageStackChildId(lTree);
    if (workContentNode.active && workContentNode.active !== desiredWorkChild) {
      run("layout.select", { stack: "work-content", child: desiredWorkChild });
    }
  }

  // Memoize host dock badge & window title updates so identical values cause 0 calls
  const allSessions = Object.values(nextState.sessions || {});
  const workingCount = allSessions.filter((sess) => Boolean(sess?.isWorkingEffective)).length;
  const blockedCount = allSessions.filter(
    (sess) =>
      sess?.effectiveActivity === "pending_approval" ||
      sess?.effectiveActivity === "awaiting_input" ||
      (sess?.children?.attention || 0) > 0
  ).length;
  const nextBadge = blockedCount > 0 ? `${blockedCount}` : workingCount > 0 ? `${workingCount}` : null;
  const g = globalThis as Record<string, any>;
  if (nextBadge !== g.__keepLastBadge) {
    g.__keepLastBadge = nextBadge;
    setBadge(nextBadge);
  }

  const ctx = activeTabId ? resolveTabContext(activeTabId, { exactFirst: true }) : null;
  const curSession = ctx?.session || (activeTabId ? lookupSessionView(nextState.sessions, activeTabId) : null);
  let nextTitle = "Herdr Keep";
  if (homeOpen) {
    const homeProj = findUnifiedProjectByKey(nextState.ui?.projectHomeKey, nextState, allSpaces, getSettings());
    if (homeProj) {
      nextTitle = `${homeProj.name} — Herdr Keep`;
    }
  } else if (curSession) {
    const spObj = ctx?.space || allSpaces.find((x) => x.id === curSession.spaceId);
    nextTitle = `${curSession.title} — ${spObj?.name || "Herdr Keep"}`;
  }
  if (nextTitle !== g.__keepLastWinTitle) {
    g.__keepLastWinTitle = nextTitle;
    setWindowTitle(nextTitle);
  }
  return {
    workingCount,
    blockedCount,
    bannerNeeded,
    suppressMarkSeen: Boolean(focusRes?.suppressMarkSeen || homeOpen),
    focusActive: Boolean(focusRes?.active),
  };
}

export function findLayoutNode(node: any, id: string): Record<string, any> | null {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children || []) {
    const hit = findLayoutNode(child, id);
    if (hit) return hit;
  }
  return null;
}

/** Gives the keyboard to what covers the thread's area: Project Home, a full-screen file, or its terminal. */
export function focusThreadContent(tabId: string): void {
  if (isProjectHomeOpen(getState())) {
    run("keep-project-home.focus");
    return;
  }
  if (getThreadFileStage(tabId).mode === "file_full") {
    run("keep-file-viewer.focus");
    return;
  }
  const own = panes().filter((p) => p.tab === tabId);
  const target = own.find((p) => p.terminal) || own[0];
  if (target) run("pane.focus", { pane: target.pane });
}

export function focusActiveTerminalPane(tabId: string | null | undefined): void {
  const f = focused();
  const allPanes = panes();
  const isDormantPane = (paneId: string | null | undefined): boolean => {
    if (!paneId) return false;
    const m = allPanes.find((p) => p?.pane === paneId)?.mod;
    return m === "keep-dormant" || m === "t3-dormant";
  };
  if (f?.shown && f.pane && !isDormantPane(f.pane)) {
    run("terminal.show", { terminal: f.shown, pane: f.pane });
    return;
  }
  const targetTab = tabId || f?.tab || null;
  if (f?.pane && !isDormantPane(f.pane) && (!targetTab || f.tab === targetTab)) {
    run("pane.focus", { pane: f.pane });
    return;
  }
  if (targetTab) {
    const targetPane = allPanes.find(
      (p) => (p?.tab === targetTab || normalizeTabId(p?.tab) === normalizeTabId(targetTab)) && Boolean(p?.terminal)
    );
    if (targetPane?.pane) {
      run("pane.focus", { pane: targetPane.pane });
      return;
    }
  }
  if (f?.pane) {
    run("pane.focus", { pane: f.pane });
  }
}

function resolveOptionVisibility(
  root: any,
  layoutObj: any = null
): {
  isNodeHidden: (node: any) => boolean;
  optionControlledHidden: Set<string>;
  optionCanHideNodes: Set<string>;
} {
  const hiddenOverrides = new Map<string, boolean>();
  const optionControlledHidden = new Set<string>();
  const optionCanHideNodes = new Set<string>();
  const rawOptions =
    layoutObj && typeof layoutObj === "object" && layoutObj.options && typeof layoutObj.options === "object"
      ? layoutObj.options
      : root && typeof root === "object" && root.options && typeof root.options === "object"
        ? root.options
        : null;
  const optionsObj = rawOptions && !Array.isArray(rawOptions) ? (rawOptions as Record<string, any>) : null;
  if (optionsObj) {
    let optValues: Record<string, unknown> | null = null;
    let unavailValues: Record<string, any> | null = null;
    try {
      const readOpts = (_herdrNs as any).layoutOptions;
      const raw = typeof readOpts === "function" ? readOpts() : null;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        optValues = raw as Record<string, unknown>;
      }
      const readUnavail = (_herdrNs as any).unavailableLayoutOptions;
      const rawUnavail = typeof readUnavail === "function" ? readUnavail() : null;
      if (rawUnavail && typeof rawUnavail === "object" && !Array.isArray(rawUnavail)) {
        unavailValues = rawUnavail as Record<string, any>;
      }
    } catch {}
    for (const [optKey, optDef] of Object.entries(optionsObj)) {
      if (!optDef || typeof optDef !== "object" || !optDef.set || typeof optDef.set !== "object") continue;
      // Match herdr-app v0.1.20 (src/layout.rs:490-506): only "switch" and "choice" options apply visibility sets;
      // unsupported option kinds remain preserved in layout() raw JSON without affecting node visibility.
      const kind = optDef.kind;
      if (kind !== "switch" && kind !== "choice") continue;
      const unavailEntry = unavailValues && Object.hasOwn(unavailValues, optKey) ? unavailValues[optKey] : null;
      const hasEffectiveOverride = Boolean(
        unavailEntry && typeof unavailEntry === "object" && Object.hasOwn(unavailEntry, "active")
      );
      if (!hasEffectiveOverride) {
        for (const branchPatches of Object.values(optDef.set as Record<string, any>)) {
          if (!branchPatches || typeof branchPatches !== "object") continue;
          for (const [nodeId, patch] of Object.entries(branchPatches as Record<string, any>)) {
            if (patch && typeof patch === "object" && patch.hidden === true) {
              optionCanHideNodes.add(nodeId);
            }
          }
        }
      }
      const rawOverride = optValues && Object.hasOwn(optValues, optKey) ? optValues[optKey] : undefined;
      if (hasEffectiveOverride && unavailEntry.active === null) {
        // Match herdr-app v0.1.20 (src/layout/option_sets.rs:513-578): an explicit null effective value means
        // all variants were blocked, so Herdr applies no patches rather than falling back to the option default.
        continue;
      }
      const rawVal = hasEffectiveOverride ? unavailEntry.active : rawOverride;
      let selectedKey: string | null = null;
      if (kind === "switch") {
        const resolved = hasEffectiveOverride
          ? rawVal === true || rawVal === "on"
            ? true
            : rawVal === false || rawVal === "off"
              ? false
              : Boolean(optDef.default)
          : typeof rawVal === "boolean"
            ? rawVal
            : Boolean(optDef.default);
        selectedKey = resolved ? "on" : "off";
      } else if (kind === "choice") {
        const validChoices = Array.isArray(optDef.choices)
          ? new Set(optDef.choices.map((c: any) => String(c?.value ?? "")).filter(Boolean))
          : null;
        const candidate = typeof rawVal === "string" ? rawVal : null;
        const resolved =
          candidate && (!validChoices || validChoices.has(candidate))
            ? candidate
            : typeof optDef.default === "string"
              ? optDef.default
              : null;
        selectedKey = resolved;
      }
      const patchMap = selectedKey ? optDef.set[selectedKey] : null;
      if (!patchMap || typeof patchMap !== "object") continue;
      for (const [nodeId, patch] of Object.entries(patchMap as Record<string, any>)) {
        if (patch && typeof patch === "object" && typeof patch.hidden === "boolean") {
          hiddenOverrides.set(nodeId, patch.hidden);
          optionControlledHidden.add(nodeId);
        }
      }
    }
  }
  return {
    isNodeHidden: (node: any) => {
      if (node?.id && hiddenOverrides.has(node.id)) return hiddenOverrides.get(node.id)!;
      return node?.hidden === true;
    },
    optionControlledHidden,
    optionCanHideNodes,
  };
}

function stackActiveChild(
  node: Record<string, any>,
  isNodeHidden: (n: any) => boolean = (n) => n?.hidden === true
): Record<string, any> | null {
  const visible = (node.children || []).filter((c: any) => c && !isNodeHidden(c));
  if (visible.length === 0) return null;
  if (node.active) {
    const matched = visible.find((c: any) => c.id === node.active);
    if (matched) return matched;
  }
  return visible[0] || null;
}

function findVisibleLayoutMod(
  node: any,
  modName: string,
  isNodeHidden: (n: any) => boolean = (n) => n?.hidden === true
): Record<string, any> | null {
  if (!node || typeof node !== "object" || isNodeHidden(node)) return null;
  if (node.mod === modName || node.content?.mod === modName) return node;
  const branch =
    node.type === "stack"
      ? [stackActiveChild(node, isNodeHidden)].filter(Boolean)
      : Array.isArray(node.children)
        ? node.children
        : [];
  for (const child of branch) {
    const hit = findVisibleLayoutMod(child, modName, isNodeHidden);
    if (hit) return hit;
  }
  return null;
}

function findLayoutModPath(node: any, modName: string): Record<string, any>[] | null {
  if (!node || typeof node !== "object") return null;
  if (node.mod === modName || node.content?.mod === modName) return [node];
  for (const child of node.children || []) {
    const sub = findLayoutModPath(child, modName);
    if (sub) return [node, ...sub];
  }
  return null;
}

export function isKeepLayoutActive(): boolean {
  const l = layout() as Record<string, any> | null | undefined;
  if (!l || typeof l !== "object") return false;
  const root = (l.root && typeof l.root === "object" ? l.root : l) as Record<string, any>;
  const { isNodeHidden } = resolveOptionVisibility(root, l);
  if (!findVisibleLayoutMod(root, "keep-header", isNodeHidden)) return false;
  return Boolean(_daemonSyncOwner || _headerMountedLocal || shared(HEADER_OWNER_SHARED_KEY));
}

export function renderKeepLayoutRequiredDialog(
  c: ThemePalette,
  {
    id,
    title,
    focusHandle,
    onClose,
  }: {
    id: string;
    title: string;
    focusHandle: FocusHandle;
    onClose: () => void;
  }
): Element {
  const l = layout() as Record<string, any> | null | undefined;
  const root =
    l && typeof l === "object" ? ((l.root && typeof l.root === "object" ? l.root : l) as Record<string, any>) : null;
  const { isNodeHidden, optionControlledHidden, optionCanHideNodes } = resolveOptionVisibility(root, l);
  const headerPath = findLayoutModPath(root, "keep-header");
  const currentLayoutName = String(shared("layout") || l?.name || "").trim();
  const optionHiddenBlocked = Boolean(
    headerPath?.some((node) => isNodeHidden(node) && Boolean(node?.id && optionControlledHidden.has(node.id)))
  );
  const showSteps: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const selectSteps: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  let unrecoverable = false;
  if (headerPath && !optionHiddenBlocked) {
    for (let i = 0; i < headerPath.length; i++) {
      const node = headerPath[i];
      if (isNodeHidden(node) || node?.hidden === true) {
        if (node?.id) showSteps.push({ cmd: "layout.show", args: { id: node.id } });
        else unrecoverable = true;
      }
      const next = i + 1 < headerPath.length ? headerPath[i + 1] : null;
      if (node?.type === "stack" && next && stackActiveChild(node, isNodeHidden)?.id !== next.id) {
        if (node.id && next.id) selectSteps.push({ cmd: "layout.select", args: { stack: node.id, child: next.id } });
        else unrecoverable = true;
      }
    }
  }
  const recoverySteps = unrecoverable ? [] : [...showSteps, ...selectSteps];
  const optionMayHideHeader = Boolean(headerPath?.some((node) => Boolean(node?.id && optionCanHideNodes.has(node.id))));
  const headerNode = headerPath ? headerPath[headerPath.length - 1] : null;
  const optionFallbackOnly = Boolean(
    !unrecoverable &&
      !optionHiddenBlocked &&
      recoverySteps.length === 0 &&
      optionMayHideHeader &&
      currentLayoutName === "keep"
  );
  const canOpenLookSettings = Boolean((optionHiddenBlocked && currentLayoutName === "keep") || optionFallbackOnly);
  const canShowInCurrentLayout = Boolean(
    !unrecoverable &&
      !canOpenLookSettings &&
      headerPath &&
      (recoverySteps.length > 0 || (currentLayoutName === "keep" && headerNode?.id))
  );
  const showSecondaryLook = Boolean(
    canShowInCurrentLayout && !optionHiddenBlocked && recoverySteps.length > 0 && optionMayHideHeader
  );
  const bodyText = canOpenLookSettings
    ? t("keepLayoutRequired.optionHiddenBody")
    : showSecondaryLook
      ? t("keepLayoutRequired.showOrLookBody")
      : canShowInCurrentLayout
        ? t("keepLayoutRequired.showHeaderBody")
        : t("keepLayoutRequired.body");
  const primaryLabel = canOpenLookSettings
    ? t("keepLayoutRequired.openLookSettingsBtn")
    : canShowInCurrentLayout
      ? t("keepLayoutRequired.showHeaderBtn")
      : t("keepLayoutRequired.switchBtn");
  const openLookSettings = () => {
    onClose();
    run("app.settings", { section: "look" });
  };
  const recoverLayout = () => {
    onClose();
    if (canOpenLookSettings) {
      run("app.settings", { section: "look" });
      return;
    }
    if (canShowInCurrentLayout) {
      if (recoverySteps.length > 0) {
        for (const step of recoverySteps) {
          run(step.cmd, step.args);
        }
      } else if (headerNode?.id) {
        run("layout.show", { id: headerNode.id });
      }
      return;
    }
    run("layout.switch", { name: "keep" });
  };
  return zedDialogFrame(c, {
    id,
    width: showSecondaryLook ? 480 : 420,
    centered: true,
    onClose,
    focusHandle,
    onKeyDown: (ev) => {
      const nk = normalizeKey(ev);
      if (nk.key === "escape" && nk.unmodified) onClose();
      else if (nk.key === "enter" && nk.unmodified) recoverLayout();
    },
    child: v_flex()
      .w_full()
      .bg(c.popover)
      .overflow_hidden()
      .child(
        zedDlgHead(c, {
          icon: "info",
          iconColor: c.muted,
          title,
          onClose,
          closeId: `${id}-close`,
        })
      )
      .child(div().px(12).pt(8).pb(16).text_size(UI.fsBody).text_color(c.muted).child(bodyText))
      .child(
        zedDlgFoot(c, {
          rightEl: [
            zedBtn(c, {
              id: `${id}-cancel`,
              label: t("common.cancel"),
              variant: "ghost",
              flush: true,
              minW: 64,
              onClick: onClose,
            }),
            showSecondaryLook &&
              zedBtn(c, {
                id: `${id}-look`,
                label: t("keepLayoutRequired.openLookSettingsBtn"),
                flush: true,
                minW: 64,
                onClick: openLookSettings,
              }),
            zedBtn(c, {
              id: `${id}-switch`,
              label: primaryLabel,
              kbd: "↵",
              variant: "primary",
              flush: true,
              minW: 64,
              onClick: recoverLayout,
            }),
          ],
        })
      ),
  });
}

export function isSidebarHidden(): boolean {
  const l = layout() as Record<string, any> | null | undefined;
  const n = findLayoutNode(l?.root || l, "sidebar");
  return Boolean(n?.hidden);
}

export function getSideAnim(): string {
  return (shared("keep.sideAnim") as string | undefined) || "open";
}

export function getPanelAnim(): string {
  return (shared("keep.panelAnim") as string | undefined) || "open";
}

export function logicalWindowWidth(): number {
  const win = hostWindow() as Record<string, any> | null | undefined;
  const rawWinW = Number(win?.bounds?.width || win?.size?.width || win?.width || 0);
  if (rawWinW > 0) return Math.round(rawWinW / hostZoom());
  const hdrW = Number(shared("keep.hdrW")) || 0;
  if (hdrW <= 0) return 0;
  if (isSidebarHidden()) return hdrW;
  const l = layout() as Record<string, any> | null | undefined;
  const sideW = Number(shared("keep.sideW")) || Number(findLayoutNode(l?.root || l, "sidebar")?.px) || 312;
  return hdrW + sideW;
}

let _cancelSideAnimTimer: (() => void) | null = null;
let _cancelPanelAnimTimer: (() => void) | null = null;

function cancelSideAnimTimer(): void {
  _cancelSideAnimTimer?.();
  _cancelSideAnimTimer = null;
}

function cancelPanelAnimTimer(): void {
  _cancelPanelAnimTimer?.();
  _cancelPanelAnimTimer = null;
}

function scheduleLayoutAnimTimer(
  cx: KeepCx | Record<string, any> | null | undefined,
  ms: number,
  fn: () => void,
  slot: "side" | "panel"
): boolean {
  if (typeof checking === "function" && checking()) return false;
  const afterFn = (cx as Record<string, any> | null | undefined)?.timer?.after;
  if (typeof afterFn !== "function") return false;
  if (slot === "side") cancelSideAnimTimer();
  else cancelPanelAnimTimer();
  let active = true;
  const handle = afterFn(ms, () => {
    if (!active) return;
    active = false;
    if (slot === "side") _cancelSideAnimTimer = null;
    else _cancelPanelAnimTimer = null;
    fn();
  }) as { cancel?: () => void } | null | undefined;
  const cancel = () => {
    active = false;
    try {
      handle?.cancel?.();
    } catch {}
  };
  if (slot === "side") _cancelSideAnimTimer = cancel;
  else _cancelPanelAnimTimer = cancel;
  return true;
}

export function closeLeftSidebar(cx: KeepCx | Record<string, any> | null = null): void {
  if (isSidebarHidden()) return;
  cancelSideAnimTimer();
  setShared("keep.sideAnim", "closing");
  if (
    !scheduleLayoutAnimTimer(
      cx,
      150,
      () => {
        if (shared("keep.sideAnim") === "closing") {
          run("layout.hide", { id: "sidebar" });
          setShared("keep.sideAnim", "open");
        }
      },
      "side"
    )
  ) {
    setShared("keep.sideAnim", "open");
    run("layout.hide", { id: "sidebar" });
  }
}

/** Set while the sidebar is hidden only because the right panel needed its room. */
const SIDE_YIELDED_KEY = "keep.sideYielded";

function openLeftSidebar(cx: KeepCx | Record<string, any> | null): void {
  setShared(SIDE_YIELDED_KEY, false);
  cancelSideAnimTimer();
  setShared("keep.sideAnim", "entering");
  run("layout.show", { id: "sidebar" });
  if (
    !scheduleLayoutAnimTimer(
      cx,
      32,
      () => {
        if (shared("keep.sideAnim") === "entering") setShared("keep.sideAnim", "open");
      },
      "side"
    )
  ) {
    setShared("keep.sideAnim", "open");
  }
}

export function toggleLeftSidebar(cx: KeepCx | Record<string, any> | null = null): void {
  if (!isSidebarHidden()) {
    setShared(SIDE_YIELDED_KEY, false);
    closeLeftSidebar(cx);
    return;
  }
  const winW = logicalWindowWidth();
  // Closing the panel brings back a sidebar that made room for it.
  const yielded = shared(SIDE_YIELDED_KEY) === true;
  if (winW > 0 && winW < 960 && isPanelOpen("panel")) {
    closeRightPanel(cx);
    if (yielded) return;
  }
  openLeftSidebar(cx);
}

export function isPanelOpen(panelId = "panel"): boolean {
  const l = layout() as Record<string, any> | null | undefined;
  const n = findLayoutNode(l?.root || l, panelId);
  return Boolean(n && !n.hidden);
}

export function openRightPanel(tabName: string, cx: KeepCx | Record<string, any> | null = null): void {
  const wasClosed = !isPanelOpen("panel");
  const isClosing = shared("keep.panelAnim") === "closing";
  if (wasClosed || isClosing) {
    const winW = logicalWindowWidth();
    if (winW > 0 && winW < 960 && !isSidebarHidden()) {
      setShared(SIDE_YIELDED_KEY, true);
      closeLeftSidebar(cx);
    }
  }
  setUi({ rightPanelTab: tabName });
  if (tabName === "diff" || tabName === "files" || tabName === "details") {
    updateSettings({ rightPanelTab: tabName });
  }
  run("layout.select", { stack: "panel-body", child: tabName });
  if (wasClosed) {
    cancelPanelAnimTimer();
    setShared("keep.panelAnim", "entering");
    run("layout.show", { id: "panel" });
    if (
      !scheduleLayoutAnimTimer(
        cx,
        32,
        () => {
          if (shared("keep.panelAnim") === "entering") setShared("keep.panelAnim", "open");
        },
        "panel"
      )
    ) {
      setShared("keep.panelAnim", "open");
    }
  } else if (isClosing) {
    cancelPanelAnimTimer();
    setShared("keep.panelAnim", "open");
  }
}

export function closeRightPanel(cx: KeepCx | Record<string, any> | null = null): void {
  if (!isPanelOpen("panel")) return;
  if (shared(SIDE_YIELDED_KEY) === true) openLeftSidebar(cx);
  cancelPanelAnimTimer();
  setShared("keep.panelAnim", "closing");
  if (
    !scheduleLayoutAnimTimer(
      cx,
      150,
      () => {
        if (shared("keep.panelAnim") === "closing") {
          run("layout.hide", { id: "panel" });
          setShared("keep.panelAnim", "open");
        }
      },
      "panel"
    )
  ) {
    setShared("keep.panelAnim", "open");
    run("layout.hide", { id: "panel" });
  }
}

export function toggleRightPanel(tabName?: string | null, cx: KeepCx | Record<string, any> | null = null): void {
  const lTree = layout() as Record<string, any> | null | undefined;
  const liveActive = findLayoutNode(lTree?.root || lTree, "panel-body")?.active || null;
  const open = isPanelOpen("panel");
  if (open && getPanelAnim() !== "closing" && (!tabName || liveActive === tabName)) {
    closeRightPanel(cx);
  } else {
    openRightPanel(tabName || getRememberedRightPanelTab() || liveActive || "diff", cx);
  }
}

export function handleUndoToast(): void {
  const toast = getState().ui.toast;
  if (!toast?.undoAction) return;
  const act = toast.undoAction;
  clearToast();
  if (act.type === "restore_thread_meta" && act.prev) {
    const machine = getTabMachine(act.tabId);
    const wasSettled = Boolean(act.prev.settled ?? act.prev.shelf === "settled");
    if (!isDaemonConnected() && !wasSettled) run("tab.unsettle", { id: act.tabId });
    enqueueDaemonMutation({
      method: "session.settle",
      params: {
        ...toRpcTargetParams(resolveDaemonTarget(machine)),
        tab_id: wireTabIdForMachine(act.tabId, machine),
        settled: wasSettled,
        reason: act.prev.settledReason || null,
      },
      threadKey: act.tabId,
      intent: { kind: "settle", settled: wasSettled, reason: act.prev.settledReason || null },
      dedupeKey: `settle:${act.tabId}`,
      patch: {
        shelf: wasSettled ? "settled" : "active",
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

function findProjectSpace(
  folder: string | null | undefined,
  machine: string | null,
  allSpaces: SpaceInfo[] = spaces()
) {
  if (!folder) return undefined;
  const normalized = normalizeFolderPath(folder);
  return normalized
    ? allSpaces.find((sp) => (sp.machine ?? null) === machine && normalizeFolderPath(sp.folder) === normalized)
    : undefined;
}

export async function createNewThread({
  projectSpaceId,
  projectName = null,
  machine,
  folder,
  name,
  worktreeMode,
  branchName,
  baseRef = null,
  expectedCheckout = null,
  skipWorktreeModeMemory = false,
  agentKind,
  customArgv = null,
  promptText,
  isScratch = false,
  shouldDispatch = null,
}: {
  projectSpaceId?: string | null;
  projectName?: string | null;
  machine?: string | null;
  folder?: string | null;
  name?: string | null;
  worktreeMode?: string | null;
  branchName?: string | null;
  baseRef?: string | null;
  /** The branch the user was shown for the existing checkout in `folder`, and a folder of its repository. */
  expectedCheckout?: { branch: string; repoFolder: string } | null;
  skipWorktreeModeMemory?: boolean;
  agentKind?: string | null;
  customArgv?: string[] | null;
  promptText?: string | null;
  isScratch?: boolean;
  shouldDispatch?: (() => boolean) | null;
}): Promise<{ ok: boolean; error?: string; code?: string; aborted?: boolean }> {
  if (shouldDispatch && !shouldDispatch()) return { ok: false, aborted: true };
  const matchedById = projectSpaceId ? (spaces().find((sp) => sp.id === projectSpaceId) as any) : null;
  const targetMachine = machine !== undefined ? machine || null : (matchedById?.machine ?? null);
  let targetFolder = folder ? await expandMachinePath(folder, targetMachine) : targetMachine ? "" : home();
  if (shouldDispatch && !shouldDispatch()) return { ok: false, aborted: true };
  let baseProjectFolder = targetFolder;
  let targetSpaceId = projectSpaceId || null;
  let isWorktree = false;
  let argv: string[] | null = null;
  const sendGuard = shouldDispatch ? () => Boolean(shouldDispatch()) : undefined;

  // Fail closed when an explicit baseRef targets an older daemon that silently ignores base_ref.
  if (baseRef && !isScratch && worktreeMode === "worktree" && !(typeof checking === "function" && checking())) {
    const mk = normalizeMachineKey(targetMachine);
    let capKnown = _baseRefCapCache.get(mk);
    if (capKnown === undefined && !targetMachine) {
      const desc = (await sendDaemonRpc((c) => c.describe()).catch(() => null)) as Record<string, any> | null;
      if (Array.isArray(desc?.methods)) {
        capKnown = desc.methods.includes("git.fetch");
        _baseRefCapCache.set(mk, capKnown);
      }
    }
    if (capKnown === undefined && targetMachine && targetFolder) {
      const probeBr = (await sendDaemonRpc((c) => c.fsBranches(targetFolder, resolveDaemonTarget(targetMachine))).catch(
        () => null
      )) as Record<string, any> | null;
      if (probeBr && typeof probeBr === "object" && probeBr.isGit) {
        capKnown =
          probeBr.supportsBaseRef === true ||
          Object.hasOwn(probeBr, "upstreamDefault") ||
          Object.hasOwn(probeBr, "repoIdentity");
        _baseRefCapCache.set(mk, capKnown);
      }
    }
    if (capKnown === false) {
      return { ok: false, error: t("newThread.baseRefUnsupportedDaemon") };
    }
  }

  let daemonPrepared = false;
  let daemonErr: unknown = null;
  try {
    const prep = (await sendDaemonRpc(
      (c) =>
        c.prepareThread(
          {
            folder: targetFolder,
            worktree_mode: isScratch ? null : worktreeMode,
            branch_name: branchName,
            ...(baseRef ? { base_ref: baseRef } : {}),
            ...(expectedCheckout
              ? { expected_branch: expectedCheckout.branch, expected_repo: expectedCheckout.repoFolder }
              : {}),
            is_scratch: Boolean(isScratch),
            agent: agentKind,
            name,
            prompt_text: promptText,
          },
          resolveDaemonTarget(targetMachine),
          sendGuard ? { shouldSend: sendGuard } : {}
        ),
      sendGuard ? { shouldSend: sendGuard } : {}
    )) as Record<string, any> | null;
    await nextTimerTurn();
    if (prep && prep.ok === false) {
      return { ok: false, error: prep.error || formatDaemonError(null, targetMachine) };
    }
    // An older daemon, or an older hub on the way to it, drops the expectation without an error.
    if (prep?.ok && expectedCheckout && prep.verifiedBranch !== expectedCheckout.branch) {
      return { ok: false, error: t("newThread.attachUnsupportedDaemon") };
    }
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
  } catch (err) {
    daemonErr = err;
    const e = err as MutationRpcError | null;
    if (e?.code === "aborted" && rpcNotWritten(e)) {
      return { ok: false, aborted: true };
    }
    if (expectedCheckout && e?.code === "worktree_changed") {
      return {
        ok: false,
        code: e.code,
        error: t("newThread.worktreeChanged", { branch: expectedCheckout.branch }),
      };
    }
    // Launch without preparation only when the daemon or peer is confirmed unavailable. Connection
    // errors look the same for a stopped daemon and a reset socket, so an unsent request is followed
    // by a read-only probe. Only a probe with no client to send through (no daemon configured) or
    // one that could not connect confirms the daemon is down; an answer, a timeout, or a
    // cancellation leaves the launcher open with "Not sent". A request that may have been written is
    // never launched around: preparation may have run ("Result unknown"). A daemon error reply keeps
    // the existing fallback.
    const targetUnreachable =
      (e?.code === "target_offline" || e?.code === "peer_offline") && e?.details?.not_sent === true;
    if (!targetUnreachable) {
      if (rpcNotWritten(e)) {
        let daemonDown = false;
        try {
          const descRes = await sendDaemonRpc((c) => c.describe(), sendGuard ? { shouldSend: sendGuard } : {});
          daemonDown = descRes == null;
        } catch (probeErr: any) {
          if (probeErr?.code === "aborted" && rpcNotWritten(probeErr)) {
            return { ok: false, aborted: true };
          }
          daemonDown =
            rpcNotWritten(probeErr) && (probeErr?.code === "daemon_offline" || probeErr?.code === "connect_failed");
        }
        if (!daemonDown) return { ok: false, error: t("toast.notSent") };
      } else if (rpcDeliveryUnknown(e)) {
        return { ok: false, error: t("toast.resultUnknown") };
      }
    }
  }

  if (
    !daemonPrepared &&
    !isScratch &&
    (worktreeMode === "worktree" || expectedCheckout) &&
    !(typeof checking === "function" && checking())
  ) {
    return { ok: false, error: formatDaemonError(daemonErr as any, targetMachine) };
  }

  if (shouldDispatch && !shouldDispatch()) {
    if (daemonPrepared && (isWorktree || isScratch) && targetFolder && !isKeepLayoutActive()) {
      notify({
        title: t("palette.newThread"),
        body: t("newThread.preparedPendingNotify", { folder: targetFolder }),
        level: "info",
      });
    }
    return { ok: false, aborted: true };
  }

  if (!daemonPrepared) {
    if (isScratch) {
      baseProjectFolder = "";
      targetSpaceId = null;
      if (targetMachine && !targetFolder) {
        targetFolder = "~";
      }
    }
    if (agentKind === "claude") {
      const cachedClaude = getCachedMachineAgents(targetMachine)?.find((a) => a.id === "claude");
      const claudeBin = cachedClaude?.run?.[0] || "claude";
      argv = targetMachine
        ? [
            "sh",
            "-lc",
            `exec '${claudeBin.replace(/'/g, "'\\''")}' --plugin-dir "$HOME/.config/herdr-app/agent-hooks/claude-plugin"`,
          ]
        : [claudeBin, "--plugin-dir", getClaudePluginDir()];
    } else if (Array.isArray(customArgv) && customArgv.length > 0) {
      argv = [...customArgv];
    } else {
      const cachedEntry = getCachedMachineAgents(targetMachine)?.find((a) => a.id === agentKind);
      argv = cachedEntry?.run && cachedEntry.run.length > 0 ? [...cachedEntry.run] : getAgentLaunchArgs(agentKind);
    }
  } else if (!argv && Array.isArray(customArgv) && customArgv.length > 0) {
    argv = [...customArgv];
  }

  // Remember last used agent, machine, and workspace isolation locally
  if (agentKind) {
    setUi({ lastAgent: agentKind });
    updateSettings({ lastAgent: agentKind });
  }
  if (isScratch) {
    setRememberedScratchMachine(targetMachine);
  } else if (baseProjectFolder && !skipWorktreeModeMemory) {
    if (worktreeMode === "local" || worktreeMode === "worktree") {
      setRememberedWorktreeMode(targetMachine, baseProjectFolder, worktreeMode);
    }
  }

  if (getUi().projectHomeKey) {
    _homeOpenedFocusTab = undefined;
    setUi({ projectHomeKey: null, projectHomeBindingKey: null, projectHomePrevTabId: null });
    selectWorkStage();
    if (_projectHomeHidPanel) {
      _projectHomeHidPanel = false;
      run("layout.show", { id: "panel" });
    }
  }

  // Persist parent project in st.projects before opening/reusing its space
  const baseGit = baseProjectFolder
    ? getState().gitCache?.[locKey(targetMachine, baseProjectFolder)] ||
      getState().gitCache?.[baseProjectFolder] ||
      null
    : null;
  const worktreeRepoRoot =
    baseProjectFolder && baseGit?.isWorktree && baseGit?.commonDir?.endsWith("/.git")
      ? normalizeFolderPath(baseGit.commonDir.slice(0, -5))
      : null;
  const persistedProjectFolder =
    baseProjectFolder && isManagedWorktreePath(baseProjectFolder, null, targetMachine) && worktreeRepoRoot
      ? worktreeRepoRoot
      : baseProjectFolder;
  const fallbackBaseName = persistedProjectFolder
    ? persistedProjectFolder.split("/").filter(Boolean).pop()
    : targetMachine
      ? `${targetMachine} ~`
      : "Project";
  const resolvedProjectName = isScratch
    ? "No project"
    : String(projectName || "").trim() || matchedById?.name || fallbackBaseName || "Project";
  if (!isScratch && persistedProjectFolder && !isManagedWorktreePath(persistedProjectFolder, null, targetMachine)) {
    registerProject({ name: resolvedProjectName, folder: persistedProjectFolder, machine: targetMachine });
    const uProj = findUnifiedProjectByKey(bindingPrefKey(targetMachine, persistedProjectFolder));
    if (uProj && uProj.bindings.length > 1) {
      setRememberedProjectMachine(uProj.projectId, bindingPrefKey(targetMachine, persistedProjectFolder));
    }
  }

  // If project folder changed (e.g. worktree) or no target space exists, open in matching space or create one
  const matchedSpace = isScratch
    ? null
    : targetSpaceId
      ? spaces().find((sp) => sp.id === targetSpaceId && (sp.machine ?? null) === targetMachine)
      : findProjectSpace(targetFolder, targetMachine);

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
  return { ok: true };
}

const _handoffNotifiedIds = new Set<string>();

function applyHandoffUpdatedEvent(tr: HandoffTransferView, owner: string | null = null): void {
  if (!tr?.id) return;
  const prev = rawDomainState().activeHandoffs?.[tr.id] || null;
  if (prev && prev.updatedAtMs > tr.updatedAtMs) return;
  _handoffChangedAt.set(tr.id, ++_handoffClock);
  mutateState((d) => {
    d.activeHandoffs = { ...(d.activeHandoffs || {}), [tr.id]: { ...tr, owner } };
  });
  // The app that started a handoff tells how it ended.
  if (owner === null && (!prev || isRunningHandoff(prev))) notifyHandoffEnd(tr);
}

function notifyHandoffEnd(tr: HandoffTransferView): void {
  if ((tr.status !== "completed" && tr.status !== "failed") || _handoffNotifiedIds.has(tr.id) || checking()) return;
  _handoffNotifiedIds.add(tr.id);

  const focusTab = typeof focused === "function" ? focused()?.tab : null;
  const targetTabRaw = tr.targetTabId || tr.srcTabId;
  const targetTab = resolveHandoffTabKey(tr.targetTabId ? tr.targetMachine : tr.srcMachine, targetTabRaw);
  const srcTab = resolveHandoffTabKey(tr.srcMachine, tr.srcTabId);
  if (tr.status === "completed") {
    const isInfo = Boolean(tr.usedFallback);
    if (focusTab && (focusTab === targetTab || focusTab === targetTabRaw) && hostWindow()?.active !== false) return;
    notify({
      title: isInfo
        ? t("toast.handoffInfo", { target: handoffTargetMention(tr) })
        : t("toast.handoffDone", { target: handoffTargetMention(tr) }),
      body: `${tr.title} · ${tr.targetAgent || tr.agent}`,
      level: "info",
      action: targetTab ? { name: "tab.select", args: { id: targetTab } } : undefined,
      keep: {
        tabId: targetTab,
        handoffStatus: isInfo ? "handoff_info" : "handoff_done",
        transferId: tr.id,
        targetMachine: tr.targetMachine,
        usedFallback: isInfo,
      },
    } as unknown as Parameters<typeof notify>[0]);
  } else if (tr.status === "failed") {
    notify({
      title: t("toast.handoffFailed", { target: handoffTargetMention(tr) }),
      body: tr.failReason || tr.title,
      level: "error",
      action: srcTab ? { name: "tab.select", args: { id: srcTab } } : undefined,
      keep: {
        tabId: srcTab,
        handoffStatus: "handoff_failed",
        transferId: tr.id,
        targetMachine: tr.targetMachine,
      },
    } as unknown as Parameters<typeof notify>[0]);
  }
}

/** This app's name for a machine: null is this machine, undefined one that is not known here. */
function machineOfCore(coreId: string | null | undefined): string | null | undefined {
  if (!coreId) return undefined;
  if (coreId === getDaemonStatus().localCoreId) return null;
  return getDaemonPeers().find((peer) => peer.core_id === coreId)?.name;
}

const machineMention = (machine: string | null | undefined): string =>
  machine === undefined ? t("handoff.otherMachine") : `@${machine ?? getLocalHostLabel()}`;

/** Where a thread was moved to. `tabKey` is null when that machine is not known here. */
export function movedTo(view: SessionView | null | undefined): { machine: string; tabKey: string | null } | null {
  const { toMachine, toCoreId, toTabId } = view?.handoffLineage ?? {};
  if (!toMachine) return null;
  let machine = machineOfCore(toCoreId);
  if (!toCoreId && toTabId) {
    // An older daemon stored a name that only it may use. Ids of moved threads are random, so the thread tells.
    const { sessions } = getState();
    machine = [null, ...getDaemonPeers().map((peer) => peer.name)].find(
      (name) => sessions[remoteScopedTabKey(name, toTabId)]
    );
  }
  return {
    machine: machineMention(machine),
    tabKey: toTabId && machine !== undefined ? remoteScopedTabKey(machine, toTabId) : null,
  };
}

/** The machine that a moved thread came from. */
export function movedFrom(view: SessionView | null | undefined): string {
  const coreId = view?.handoffBanner?.fromCoreId;
  if (coreId || !view) return machineMention(machineOfCore(coreId));
  const tabId = normalizeTabId(view.id);
  const source = Object.values(getState().sessions).find((other) => other.handoffLineage?.toTabId === tabId);
  return machineMention(source && (source.machine ?? null));
}

/** The target of a handoff that `tr.owner` runs, which names other machines in its own way. */
export function handoffTargetMention(tr: HandoffTransferView): string {
  const owner = tr.owner ?? null;
  if (tr.targetMachine === "local") return machineMention(owner);
  const machine = machineOfCore(tr.targetCoreId);
  return machineMention(machine === undefined && owner === null ? tr.targetMachine : machine);
}

function tabCoreId(tabId: string): string | null {
  const machine = getTabMachine(tabId);
  if (!machine) return getDaemonStatus().localCoreId;
  return getDaemonPeers().find((peer) => peer.name === machine)?.core_id ?? null;
}

/** Tab ids repeat across machines, so the handoff of a peer's thread is not one of a local tab. */
function handoffCanStartAt(tr: HandoffTransferView, tabId: string): boolean {
  const owner = tr.owner ?? null;
  const onOwner = !tr.srcMachine || tr.srcMachine === "local";
  if (!onOwner) {
    const coreId = tr.srcCoreId ? tabCoreId(tabId) : null;
    if (coreId) return coreId === tr.srcCoreId;
    // An older daemon does not tell the Core. Every Core counts adopted terminals from the start, so
    // this could be the thread of another machine, and its Cancel would stop a handoff there.
    if (owner !== null && normalizeTabId(tabId).startsWith("adopt:tb:")) return false;
  }
  const slash = tabId.indexOf("/");
  if (slash > 0) {
    const machine = tabId.slice(0, slash);
    // A peer names other machines, and this one, in its own way.
    return onOwner ? machine === owner : owner === null ? machine === tr.srcMachine : machine !== owner;
  }
  const isRemote = onOwner ? owner !== null : owner === null;
  return !isRemote || !spaces().some((sp) => !sp.machine && sp.tabs?.some((tab) => tab.id === tabId));
}

export function getActiveHandoffForTab(
  tabId: string | null | undefined,
  stArg: KeepState | null = null
): HandoffTransferView | null {
  const bare = normalizeTabId(tabId);
  if (!bare) return null;
  const st = stArg || getState();
  const map = st.activeHandoffs || {};
  let latest: HandoffTransferView | null = null;
  for (const tr of Object.values(map)) {
    if (!tr) continue;
    if (normalizeTabId(tr.srcTabId) !== bare && tr.srcTabId !== tabId) continue;
    if (!handoffCanStartAt(tr, String(tabId))) continue;
    if (!["queued_busy", "running", "staged", "activated", "failed"].includes(tr.status)) continue;
    if (!latest || (tr.updatedAtMs || 0) >= (latest.updatedAtMs || 0)) latest = tr;
  }
  return latest;
}

export function getHandoffTransfer(
  transferId: string | null | undefined,
  stArg: KeepState | null = null
): HandoffTransferView | null {
  if (!transferId) return null;
  const st = stArg || getState();
  return st.activeHandoffs?.[transferId] || null;
}

export async function handoffPreflight(params: {
  tabId: string;
  srcMachine?: string | null;
  targetMachine: string;
  mode?: string | null;
  codeScope?: string | null;
  crossAgentFallback?: boolean | null;
  targetAgent?: string | null;
  includeGitignored?: string[];
}): Promise<HandoffPreflightReport> {
  return (await sendDaemonRpc((c) =>
    c.handoffPreflight({
      tab_id: wireTabIdForMachine(params.tabId, params.srcMachine || null),
      src_machine: params.srcMachine || null,
      target_machine: params.targetMachine,
      ...(params.mode ? { mode: params.mode } : {}),
      ...(params.codeScope ? { code_scope: params.codeScope } : {}),
      ...(typeof params.crossAgentFallback === "boolean" ? { cross_agent_fallback: params.crossAgentFallback } : {}),
      ...(params.targetAgent ? { target_agent: params.targetAgent } : {}),
      ...(Array.isArray(params.includeGitignored) ? { include_gitignored: params.includeGitignored } : {}),
    })
  )) as HandoffPreflightReport;
}

export async function handoffStart(params: {
  tabId: string;
  srcMachine?: string | null;
  targetMachine: string;
  mode?: string | null;
  sourceDisposition?: string | null;
  codeScope?: string | null;
  crossAgentFallback?: boolean | null;
  targetAgent?: string | null;
  includeGitignored?: string[];
  waitForIdle?: boolean;
  cleanHandoff?: boolean;
}): Promise<{ transfer: HandoffTransferView }> {
  const res = (await sendDaemonRpc((c) =>
    c.handoffStart({
      tab_id: wireTabIdForMachine(params.tabId, params.srcMachine || null),
      src_machine: params.srcMachine || null,
      target_machine: params.targetMachine,
      ...(params.mode ? { mode: params.mode } : {}),
      ...(params.sourceDisposition ? { source_disposition: params.sourceDisposition } : {}),
      ...(params.codeScope ? { code_scope: params.codeScope } : {}),
      ...(typeof params.crossAgentFallback === "boolean" ? { cross_agent_fallback: params.crossAgentFallback } : {}),
      ...(params.targetAgent ? { target_agent: params.targetAgent } : {}),
      ...(Array.isArray(params.includeGitignored) ? { include_gitignored: params.includeGitignored } : {}),
      wait_for_idle: Boolean(params.waitForIdle),
      clean_handoff: Boolean(params.cleanHandoff),
    })
  )) as { transfer: HandoffTransferView };
  if (res?.transfer?.id) applyHandoffUpdatedEvent(res.transfer);
  return res;
}

export async function handoffCancel(transferId: string): Promise<{ transfer: HandoffTransferView }> {
  const tr = getHandoffTransfer(transferId);
  const owner = tr?.owner ?? null;
  try {
    const res = (await sendDaemonRpc((c) => c.handoffCancel(transferId, resolveDaemonTarget(owner)))) as {
      transfer: HandoffTransferView;
    };
    if (res?.transfer?.id) applyHandoffUpdatedEvent(res.transfer, owner);
    return res;
  } catch (err: any) {
    notify({
      title: t("toast.handoffCancelFailed", { target: tr ? handoffTargetMention(tr) : t("handoff.otherMachine") }),
      body: String(err?.message || err),
      level: "error",
    } as Parameters<typeof notify>[0]);
    throw err;
  }
}

export async function handoffRetry(transferId: string): Promise<{ transfer: HandoffTransferView }> {
  const tr = getHandoffTransfer(transferId);
  const owner = tr?.owner ?? null;
  try {
    const res = (await sendDaemonRpc((c) => c.handoffRetry(transferId, resolveDaemonTarget(owner)))) as {
      transfer: HandoffTransferView;
    };
    if (res?.transfer?.id) applyHandoffUpdatedEvent(res.transfer, owner);
    return res;
  } catch (err: any) {
    notify({
      title: t("toast.handoffFailed", { target: tr ? handoffTargetMention(tr) : t("handoff.otherMachine") }),
      body: String(err?.message || err),
      level: "error",
    } as Parameters<typeof notify>[0]);
    throw err;
  }
}

export async function handoffDismissBanner(tabId: string): Promise<any> {
  const existing = lookupSessionView(getState().sessions, tabId);
  const metaKey = existing?.id || tabId;
  const machine = getTabMachine(metaKey);
  const res = await sendDaemonRpc((c) =>
    c.handoffDismissBanner(wireTabIdForMachine(metaKey, machine), resolveDaemonTarget(machine))
  );
  if (res?.session) {
    applyLifecycleSession(metaKey, machine, res.session as SessionView);
  }
  return res;
}
