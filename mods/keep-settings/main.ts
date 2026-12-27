import {
  View,
  div,
  svg,
  PathBuilder,
  type AsyncContext,
  type ClickEvent,
  type Color,
  type Context,
  type Element,
  type FocusHandle,
} from "gpui-kit";
import { v_flex, h_flex, type InputState, Popup, ScrollHandle } from "gpui-base";
import { home, knownAgents, pickFolder, run, hc, updates, checking } from "herdr";
import type { Locale } from "../../src/keep_i18n.ts";
import type {
  KeepCx,
  KeepSettings as KeepSettingsData,
  KeepState,
  ResolvedMachineAgent,
  SnoozePreset,
  ThemePalette,
  ViewScope,
} from "../../src/keep_types.ts";
import type { MachineOption } from "../../src/keep_core.ts";
import { FolderBrowserController } from "../../src/keep_folder_browser.ts";
import {
  type HistoryEntry,
  type HistoryMeta,
  SettingsHistory,
  changedSetting,
} from "../../src/keep_settings_history.ts";
import {
  C,
  I,
  UI,
  MAX_PINNED_AGENTS,
  getCachedMachineAgents,
  reconcileMachineAgentPins,
  resolveMachineAgentCatalog,
  toggleMachineAgentPin,
  syncCachedAgentPins,
  renderAgentIcon,
  renderProjectIcon,
  DEFAULT_SETTINGS,
  DEFAULT_SESSION_HANDOFF,
  DEFAULT_WORKTREE_CLEANUP,
  OFF_WORKTREE_CLEANUP_DEFAULTS,
  LOCAL_SCOPE_ID,
  anyCleanupRuleActive,
  resolveCleanupRule,
  projectOverrideKeyForProject,
  getAllProjects,
  findUnifiedProjectByKey,
  normalizeMachineKey,
  getMachineHealth,
  formatHostLabel,
  getSettings,
  getFleetSettings,
  getScopeSettings,
  hasScopeOverride,
  countScopeOverrides,
  getKeyScopeOverrides,
  getKeyScopeOverridesMap,
  updateSettings,
  widenedCleanup,
  isInputFocused,
  cleanupRuleActs,
  resetSettingKey,
  projectCleanupFieldPatch,
  resetRememberedLocalPrefs,
  cleanupRemovedMachineLocalPrefs,
  getState,
  runStorageCleanup,
  formatSinceAge,
  lastProjectIconCheck,
  refreshProjectIcons,
  projectIconRefreshText,
  type ProjectIconRefresh,
  formatSnoozePresetItem,
  refreshMachinesList,
  getMachineOptions,
  getLocalHostLabel,
  probeMachineAgents,
  getDaemonStatus,
  getDaemonPeers,
  reconnectDaemon,
  CLIENT_SCHEMA_VERSION,
  CLIENT_RELEASE_VERSION,
  buildShortcutMap,
  getHerdrAppearance,
  readHerdrAppearance,
  copyToClipboard,
  zedIconBtn,
  zedBtn,
  zedInputBar,
  zedSearchBar,
  zedSectionHead,
  zedEmpty,
  zedMenuRow,
  zedNotice,
  zedTile,
  zedMenuList,
  zedFloatCard,
  zedFocusOrder,
  machineTone,
  ACTION_ICON,
  createPlaceholderSync,
  zedDisclosureHeader,
  zedPill,
  zedKbd,
  zedDlgHead,
  zedDialogFrame,
  zedSwitch,
  zedSeg,
  zedStepper,
  t,
  zedInteractive,
  zedTabStrip,
  zedListRow,
  zedDisclosureBody,
  zedScrollRegion,
  zedScrollThumb,
  withAlpha,
  setQaScopeMeta,
  withFrameSnapshot,
  createViewScope,
  bindPopupEscapeKey,
  normalizeKey,
  onInputChange,
  newTextInput,
  flexTruncateText,
  withActiveLocale,
  getLanguageSetting,
  detectSystemLocale,
  isKeepLayoutActive,
  renderKeepLayoutRequiredDialog,
  hostZoom,
  measureHeight,
  measuredHeight,
  formatStroke,
  shortFolder,
  activeRowLook,
  mixHex,
  machineIcon,
  isMacPlatform,
  safeCloseOverlay,
  overlayProps,
} from "../../src/keep_core.ts";

interface TabDef {
  id: "display" | "automation" | "storage" | "system";
  labelKey: string;
  icon: string;
}

const SETTINGS_TABS: readonly TabDef[] = [
  { id: "display", labelKey: "settings.tabDisplay", icon: "sidebar" },
  { id: "automation", labelKey: "settings.tabAutomation", icon: "sparkles" },
  { id: "storage", labelKey: "settings.tabStorage", icon: "hard-drive" },
  { id: "system", labelKey: "settings.tabSystem", icon: "server" },
];

const LEGACY_TAB_MAP: Record<string, TabDef["id"]> = {
  display: "display",
  general: "display",
  appearance: "display",
  automation: "automation",
  threads: "automation",
  snooze: "automation",
  memory: "automation",
  storage: "storage",
  locations: "storage",
  cleanup: "automation",
  system: "system",
  machines: "system",
  agents: "system",
  herdr: "system",
};

const AUTOMATION_OVERRIDE_KEYS = [
  "sidebarAutoSettleOnMerge",
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleKeepPullRequests",
  "snoozePresets",
  "snoozeWakePolicy",
  "unloadSettledWhenIdle",
  "unloadGraceSeconds",
  "unloadSnoozedWhenIdle",
  "autoResumeOnUnsettle",
  "childAwaitMode",
  "worktreeCleanup.mode",
  "worktreeCleanup.worktreeOnDelete",
  "worktreeCleanup.worktreeOnClose",
  "worktreeCleanup.worktreeOnMerge",
  "worktreeCleanup.worktreeSettledAfterDays",
  "worktreeCleanup.worktreeUnchanged",
  "worktreeCleanup.worktreeKeepWhen",
  "settledThreadCleanupAction",
] as const;

const STORAGE_OVERRIDE_KEYS = ["gitAutoFetchMinutes", "projectsBaseDir", "worktreeBaseDir", "scratchBaseDir"] as const;

/** The layout before any preset is picked. It has no card: a button in the section head restores it. */
const SIDEBAR_DEFAULT_PATCH = {
  uxGroupAttention: DEFAULT_SETTINGS.uxGroupAttention,
  uxHighlightNeedsYou: DEFAULT_SETTINGS.uxHighlightNeedsYou,
  sidebarWorkingShelfEnabled: DEFAULT_SETTINGS.sidebarWorkingShelfEnabled,
  boringSidebarEnabled: DEFAULT_SETTINGS.boringSidebarEnabled,
  boringSidebarMultilineRows: DEFAULT_SETTINGS.boringSidebarMultilineRows,
  uxCompactRows: DEFAULT_SETTINGS.uxCompactRows,
  uxCompactShelfRows: DEFAULT_SETTINGS.uxCompactShelfRows,
  uxQuietChrome: DEFAULT_SETTINGS.uxQuietChrome,
  uxSelectionStyle: DEFAULT_SETTINGS.uxSelectionStyle,
};

const SIDEBAR_PRESETS = [
  {
    id: "inbox",
    titleKey: "settings.presetSidebarInboxTitle",
    subKey: "settings.presetSidebarInboxSub",
    patch: {
      uxGroupAttention: true,
      uxHighlightNeedsYou: true,
      sidebarWorkingShelfEnabled: true,
      boringSidebarEnabled: false,
      boringSidebarMultilineRows: false,
      uxCompactRows: false,
      uxCompactShelfRows: true,
      uxQuietChrome: false,
      uxSelectionStyle: "surface",
    },
  },
  {
    id: "projects",
    titleKey: "settings.presetSidebarProjectsTitle",
    subKey: "settings.presetSidebarProjectsSub",
    patch: {
      uxGroupAttention: true,
      uxHighlightNeedsYou: true,
      sidebarWorkingShelfEnabled: false,
      boringSidebarEnabled: true,
      boringSidebarMultilineRows: true,
      uxCompactRows: false,
      uxCompactShelfRows: true,
      uxQuietChrome: false,
      uxSelectionStyle: "surface",
    },
  },
  {
    id: "compact",
    titleKey: "settings.presetSidebarCompactTitle",
    subKey: "settings.presetSidebarCompactSub",
    patch: {
      uxGroupAttention: false,
      uxHighlightNeedsYou: false,
      sidebarWorkingShelfEnabled: true,
      boringSidebarEnabled: true,
      boringSidebarMultilineRows: false,
      uxCompactRows: true,
      uxCompactShelfRows: true,
      uxQuietChrome: true,
      uxSelectionStyle: "surface",
    },
  },
] as const;

const POLICY_PRESETS = [
  {
    id: "safe",
    titleKey: "settings.presetPolicySafeTitle",
    subKey: "settings.presetPolicySafeSub",
    patch: {
      sidebarAutoSettleOnMerge: false,
      sidebarAutoSettleAfterDays: null,
      sidebarAutoSettleKeepPullRequests: true,
      unloadSettledWhenIdle: false,
      unloadSnoozedWhenIdle: false,
      unloadGraceSeconds: 30,
      autoResumeOnUnsettle: true,
      settledThreadCleanupAction: "archive_thread",
      worktreeCleanup: {
        mode: "off",
        worktreeOnDelete: false,
        worktreeOnClose: false,
        worktreeOnMerge: false,
        worktreeSettledAfterDays: null,
        worktreeUnchanged: false,
        worktreeKeepWhen: "uncommitted-changes",
      },
    },
  },
  {
    id: "balanced",
    titleKey: "settings.presetPolicyBalancedTitle",
    subKey: "settings.presetPolicyBalancedSub",
    patch: {
      sidebarAutoSettleOnMerge: true,
      sidebarAutoSettleAfterDays: 7,
      sidebarAutoSettleKeepPullRequests: false,
      unloadSettledWhenIdle: true,
      unloadSnoozedWhenIdle: false,
      unloadGraceSeconds: 10,
      autoResumeOnUnsettle: true,
      settledThreadCleanupAction: "delete_thread",
      worktreeCleanup: {
        mode: "custom",
        worktreeOnDelete: true,
        worktreeOnClose: true,
        worktreeOnMerge: false,
        worktreeSettledAfterDays: null,
        worktreeUnchanged: false,
        worktreeKeepWhen: "uncommitted-changes",
      },
    },
  },
  {
    id: "lean",
    titleKey: "settings.presetPolicyLeanTitle",
    subKey: "settings.presetPolicyLeanSub",
    patch: {
      sidebarAutoSettleOnMerge: true,
      sidebarAutoSettleAfterDays: 3,
      sidebarAutoSettleKeepPullRequests: true,
      unloadSettledWhenIdle: true,
      unloadSnoozedWhenIdle: true,
      unloadGraceSeconds: 3,
      autoResumeOnUnsettle: true,
      settledThreadCleanupAction: "archive_thread",
      worktreeCleanup: {
        mode: "custom",
        worktreeOnDelete: true,
        worktreeOnClose: true,
        worktreeOnMerge: true,
        worktreeSettledAfterDays: 7,
        worktreeUnchanged: true,
        worktreeKeepWhen: "uncommitted-changes",
      },
    },
  },
] as const;

interface BrowsingLocMeta {
  key: string;
  inputRef: InputState;
  title: string;
}

interface MachineListEntry {
  scope: string;
  machineName: string | null;
  label: string;
  hostLabel: string;
  online: boolean;
}

type ResolvedSettingsData = ReturnType<typeof getScopeSettings>;

interface SettingsRenderCache {
  machines: MachineListEntry[];
  hasScopeSwitchUi: boolean;
  settings: ResolvedSettingsData;
  fleet: ResolvedSettingsData;
  allProjs: Array<Record<string, any>> | null;
  state: KeepState | null;
  scopeSettings: Map<string, ResolvedSettingsData>;
  scopeTotalCounts: Map<string, number>;
  keyOverrides: Map<string, Array<{ scope: string; machineName: string | null; label: string; value: any }>>;
}

function sameSnoozePreset(a: SnoozePreset, b: SnoozePreset): boolean {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "after") return Number(a.minutes) === Number(b.minutes);
  return String(a.day ?? "") === String(b.day ?? "") && String(a.time ?? "") === String(b.time ?? "");
}

/* ---------- Thread lifecycle (스레드 수명주기 탭) ---------- */

type ToneKind = "blue" | "indigo" | "cyan" | "amber" | "emerald" | "violet" | "blocked";
type LcEdgeId = "snztimes" | "wake" | "snzsleep" | "sleep" | "resume" | "settle" | "cleanup" | "worktree";
type LcNodeId = "snz" | "act" | "slp" | "set" | "arc" | "del" | "wt";
type LcKind = "on" | "off" | "manual";

/** The lifecycle values the graph, the preset cards and the edge panes read. */
interface LcVals {
  settleDays: number | null;
  settleOnMerge: boolean;
  keepPr: boolean;
  unloadSettled: boolean;
  unloadSnoozed: boolean;
  grace: number;
  autoResume: boolean;
  wakeEarly: boolean;
  snoozeCount: number;
  wcOn: boolean;
  action: string;
  wcSettledDays: number | null;
  wcOnMerge: boolean;
  wcUnchanged: boolean;
  wcOnDelete: boolean;
  wcOnClose: boolean;
  keepWhen: string;
  childAuto: boolean;
}

function lcVals(ms: Record<string, any>, snoozeCount: number): LcVals {
  const wc = ms.worktreeCleanup || DEFAULT_WORKTREE_CLEANUP;
  return {
    settleDays: ms.sidebarAutoSettleAfterDays ?? null,
    settleOnMerge: Boolean(ms.sidebarAutoSettleOnMerge),
    keepPr: Boolean(ms.sidebarAutoSettleKeepPullRequests),
    unloadSettled: Boolean(ms.unloadSettledWhenIdle),
    unloadSnoozed: Boolean(ms.unloadSnoozedWhenIdle),
    grace: Number(ms.unloadGraceSeconds ?? 10),
    autoResume: ms.autoResumeOnUnsettle !== false,
    wakeEarly: ms.snoozeWakePolicy === "on_escalation",
    snoozeCount,
    wcOn: wc.mode === "custom",
    action: ms.settledThreadCleanupAction || "delete_thread",
    wcSettledDays: wc.worktreeSettledAfterDays ?? null,
    wcOnMerge: Boolean(wc.worktreeOnMerge),
    wcUnchanged: Boolean(wc.worktreeUnchanged),
    wcOnDelete: Boolean(wc.worktreeOnDelete),
    wcOnClose: Boolean(wc.worktreeOnClose),
    keepWhen: wc.worktreeKeepWhen || "uncommitted-changes",
    childAuto: ms.childAwaitMode !== "manual",
  };
}

/** Settings with a policy preset's patch laid over them (the nested worktree rule merges). */
function lcWithPatch(ms: Record<string, any>, patch: Record<string, any>): Record<string, any> {
  const wc = ms.worktreeCleanup || DEFAULT_WORKTREE_CLEANUP;
  return { ...ms, ...patch, worktreeCleanup: { ...wc, ...(patch.worktreeCleanup || {}) } };
}

/** Leaf keys of a preset patch whose value differs from `ms` (worktree rule fields count one by one). */
function lcPatchDiff(ms: Record<string, any>, patch: Record<string, any>): string[] {
  const wc = ms.worktreeCleanup || DEFAULT_WORKTREE_CLEANUP;
  const out: string[] = [];
  for (const [k, v] of Object.entries(patch)) {
    if (k === "worktreeCleanup") {
      for (const [sub, sv] of Object.entries(v as Record<string, any>)) {
        if ((wc[sub] ?? null) !== sv) out.push(`worktreeCleanup.${sub}`);
      }
    } else if ((ms[k] ?? null) !== v) out.push(k);
  }
  return out;
}

/** A preset's value for a leaf key (`worktreeCleanup.mode` style for the nested rule), or undefined. */
function lcPresetValue(patch: Record<string, any>, key: string): any {
  if (key.startsWith("worktreeCleanup."))
    return (patch.worktreeCleanup as Record<string, any> | undefined)?.[key.slice(16)];
  return patch[key];
}

const lcCleanupOn = (v: LcVals): boolean => v.wcOn && (v.wcSettledDays != null || v.wcOnMerge || v.wcUnchanged);
const lcTarget = (v: LcVals): LcNodeId =>
  v.action === "archive_thread" ? "arc" : v.action === "worktree_only" ? "wt" : "del";

function lcEdgeOn(id: LcEdgeId, v: LcVals): boolean {
  switch (id) {
    case "snztimes":
    case "wake":
      return true;
    case "snzsleep":
      return v.unloadSnoozed;
    case "sleep":
      return v.unloadSettled;
    case "resume":
      return v.autoResume;
    case "settle":
      return v.settleDays != null || v.settleOnMerge;
    case "cleanup":
      return lcCleanupOn(v);
    case "worktree":
      return v.wcOn && (v.wcOnDelete || v.wcOnClose);
  }
}

function lcEdgeKind(id: LcEdgeId, v: LcVals): LcKind {
  return lcEdgeOn(id, v) ? "on" : "off";
}

/** Name of the cleanup chip: what the rule does with a matching thread. */
function lcCleanupName(action: string): string {
  return action === "archive_thread"
    ? t("settings.lcChipCleanupArchive")
    : action === "worktree_only"
      ? t("settings.lcChipCleanupWorktree")
      : t("settings.lcChipCleanupDelete");
}

/**
 * A chip's rule name and current value: ‘자동 정리’ + ‘7일 · PR 종료’. `full` spells out every cleanup
 * condition; without it the cleanup chip shows the first one and a count, so compare and announce with
 * `full`, never with the shortened text.
 */
function lcChipLabel(id: LcEdgeId, v: LcVals, full = false): [string, string] {
  const off = t("settings.lcValOff");
  switch (id) {
    case "snztimes":
      return [t("settings.lcChipSnooze"), t("settings.lcValTimes", { n: v.snoozeCount })];
    case "wake":
      return [t("settings.lcChipWake"), v.wakeEarly ? t("settings.lcValScheduledOrNew") : t("settings.lcValScheduled")];
    case "snzsleep":
      return [t("settings.lcChipSleep"), v.unloadSnoozed ? t("settings.lcValAfterSecs", { n: v.grace }) : off];
    case "sleep":
      return [t("settings.lcChipSleep"), v.unloadSettled ? t("settings.lcValAfterSecs", { n: v.grace }) : off];
    case "resume":
      return [
        t("settings.lcChipResume"),
        v.autoResume ? t("settings.lcValAgentRestarts") : t("settings.lcValRunButtonOnly"),
      ];
    case "settle": {
      const parts = [
        v.settleDays != null ? t("settings.lcValDays", { n: v.settleDays }) : "",
        v.settleOnMerge ? t("settings.lcValPrEnded") : "",
      ].filter(Boolean);
      return [t("settings.lcChipSettle"), lcEdgeOn("settle", v) ? parts.join(" · ") : off];
    }
    case "cleanup": {
      if (!lcCleanupOn(v)) return [t("settings.lcChipCleanupOff"), off];
      const parts = [
        v.wcSettledDays != null
          ? v.wcSettledDays === 0
            ? t("settings.lcValNow")
            : t("settings.lcValDays", { n: v.wcSettledDays })
          : "",
        v.wcOnMerge ? t("settings.lcValMerged") : "",
        v.wcUnchanged ? t("settings.lcValUnchanged") : "",
      ].filter(Boolean);
      // The chip sits in the gap between Settled and the results and must never be cut off: the first
      // condition and a count of the rest always fit; the pane lists them all.
      const value =
        full || parts.length < 2
          ? parts.join(" · ")
          : `${parts[0]} ${t("settings.lcValMore", { n: parts.length - 1 })}`;
      return [lcCleanupName(v.action), value];
    }
    case "worktree": {
      if (!lcEdgeOn("worktree", v)) return [t("settings.lcChipWorktree"), t("settings.lcValKept")];
      const list = [v.wcOnDelete ? t("settings.lcValOnDelete") : "", v.wcOnClose ? t("settings.lcValOnClose") : ""]
        .filter(Boolean)
        .join("·");
      return [t("settings.lcChipWorktree"), t("settings.lcValOnWhen", { list })];
    }
  }
}

/** The widest value a chip can ever show, so the graph keeps one size whatever the settings are. */
function lcWidestChip(id: "sleep" | "cleanup" | "settle"): Array<[string, string]> {
  if (id === "sleep") return [[t("settings.lcChipSleep"), t("settings.lcValAfterSecs", { n: 300 })]];
  if (id === "settle")
    return [[t("settings.lcChipSettle"), `${t("settings.lcValDays", { n: 30 })} · ${t("settings.lcValPrEnded")}`]];
  const values = [t("settings.lcValMerged"), t("settings.lcValUnchanged"), t("settings.lcValDays", { n: 30 })].map(
    (first) => `${first} ${t("settings.lcValMore", { n: 2 })}`
  );
  return ["archive_thread", "delete_thread", "worktree_only"].flatMap((a) =>
    values.map((value): [string, string] => [lcCleanupName(a), value])
  );
}

/** The three value pills a preset card shows: settle · sleep · removal. */
function lcPresetPills(v: LcVals) {
  const settle =
    v.settleDays != null
      ? t("settings.lcPillSettleDays", { n: v.settleDays })
      : v.settleOnMerge
        ? t("settings.lcPillSettlePr")
        : t("settings.lcPillSettleOff");
  const sleep = v.unloadSettled ? t("settings.lcPillSleepSecs", { n: v.grace }) : t("settings.lcPillSleepOff");
  const rules = lcCleanupOn(v);
  const [act, icon] =
    v.action === "archive_thread"
      ? [t("settings.lcActArchive"), LC_NODE_META.arc.icon]
      : v.action === "worktree_only"
        ? [t("settings.lcActWorktree"), LC_NODE_META.wt.icon]
        : [t("settings.lcActDelete"), LC_NODE_META.del.icon];
  const gone = rules
    ? v.wcSettledDays != null
      ? t("settings.lcPillGoneDays", { n: v.wcSettledDays, act })
      : t("settings.lcPillGoneRules", { act })
    : t("settings.lcPillGoneOff");
  return [
    {
      icon: LC_NODE_META.set.icon,
      label:
        v.settleDays != null
          ? t("settings.lcValDays", { n: v.settleDays })
          : v.settleOnMerge
            ? "PR"
            : t("settings.lcOff"),
      tooltip: settle,
      on: v.settleDays != null || v.settleOnMerge,
    },
    {
      icon: LC_NODE_META.slp.icon,
      label: v.unloadSettled ? t("settings.lcSecs", { n: v.grace }) : t("settings.lcOff"),
      tooltip: sleep,
      on: v.unloadSettled,
    },
    {
      icon: rules ? icon : "hard-drive",
      label:
        rules && v.wcSettledDays != null
          ? t("settings.lcValDays", { n: v.wcSettledDays })
          : rules
            ? t("settings.lcOn")
            : t("settings.lcValKept"),
      tooltip: gone,
      on: rules,
    },
  ];
}

/**
 * Graph geometry (px). The layout never depends on setting values: every node in a column is as wide
 * as the longest title or subtitle that column can show in this locale, and the gaps between columns
 * leave room for the widest chip value. Only the locale or the host font size changes it.
 */
const LC_W = 880;
// The worktree "settled for" steppers can show "0 days (now)", wider than the default value well.
const WC_DAYS_STEPPER_W = 96;
const LC_H = 264;
const LC_NODE_H = 40;
const LC_GROUP_TOP = 24;
const LC_GROUP_H = 236;
const LC_Y_TOP = 60;
const LC_Y_MID = 142;
const LC_Y_BOTTOM = 224;
/** Icon inset on the left (12 + 24 icon + 8 gap); the same inset is kept on the right so text centres. */
const LC_NODE_INSET = 44;
/** Room a between-node chip keeps from the nodes on its sides, both sides together. */
const LC_CHIP_MARGIN = 12;
const LC_COLUMN_OF: Record<LcNodeId, 0 | 1 | 2> = { act: 0, snz: 0, set: 1, slp: 1, arc: 2, del: 2, wt: 2 };
const LC_NODE_META: Record<LcNodeId, { key: string; sub: string | null; icon: string; tone: ToneKind }> = {
  act: { key: "settings.lcNodeActive", sub: null, icon: "play", tone: "blue" },
  snz: { key: "settings.lcNodeSnoozed", sub: null, icon: ACTION_ICON.snooze, tone: "indigo" },
  set: { key: "settings.lcNodeSettled", sub: null, icon: ACTION_ICON.settle, tone: "emerald" },
  slp: { key: "settings.lcNodeAsleep", sub: null, icon: ACTION_ICON.sleep, tone: "cyan" },
  arc: { key: "settings.lcNodeArchived", sub: "settings.lcSubArchived", icon: ACTION_ICON.archive, tone: "violet" },
  del: { key: "settings.lcNodeDeleted", sub: "settings.lcSubDeleted", icon: ACTION_ICON.delete, tone: "blocked" },
  wt: { key: "settings.lcNodeWorktree", sub: "settings.lcSubWorktree", icon: "git-branch", tone: "amber" },
};
const LC_GROUP_KEYS = ["settings.lcGroupVisible", "settings.lcGroupAway", "settings.lcGroupGone"] as const;

/** Text widths the layout needs, measured once per locale/font size by hidden probes in the graph. */
interface LcMeasure {
  /** Widest title or subtitle per column. */
  col: [number, number, number];
  /** Widest chip (padding and icon included) for these edges. */
  sleep: number;
  cleanup: number;
  settle: number;
}

interface LcLine {
  id: LcEdgeId | null;
  kind: LcKind;
  pts: ReadonlyArray<readonly [number, number]>;
  arrow: boolean;
}

interface LcGeom {
  W: number;
  groups: Array<{ x: number; w: number; key: string }>;
  nodes: Record<LcNodeId, { x: number; y: number; w: number }>;
  chips: Array<{ id: LcEdgeId; x: number; y: number; maxW: number | null }>;
  junction: readonly [number, number];
  note: readonly [number, number];
}

function lcGeom(m: LcMeasure): LcGeom {
  const nw = m.col.map((w) => Math.max(140, Math.ceil(w) + 2 * LC_NODE_INSET)) as [number, number, number];
  const cw = [Math.max(216, nw[0] + 76), Math.max(170, nw[1] + 30), Math.max(162, nw[2] + 22)];
  // Inset of a node inside its column frame, on each side.
  const ins = cw.map((w, i) => (w - nw[i]) / 2);
  // The settle and cleanup chips sit between two nodes, so each gap is at least its chip's widest value
  // plus a small margin: no value is ever cut off, whatever the locale or setting.
  const fit0 = Math.ceil(m.settle + LC_CHIP_MARGIN - ins[0] - ins[1]);
  const fit1 = Math.ceil(m.cleanup + LC_CHIP_MARGIN - ins[1] - ins[2]);
  let gap0 = Math.max(164, fit0);
  let gap1 = Math.max(Math.ceil(m.sleep / 2 + m.cleanup / 2 + 36 - cw[1] / 2), fit1, 80);
  let W = Math.max(LC_W, cw[0] + gap0 + cw[1] + gap1 + cw[2]);
  // Too wide for the stage (long locale strings): give back room between the columns down to each
  // chip's fit. Whatever is left scrolls sideways behind an edge fade.
  const shrink = (gap: number, floor: number): number => {
    const d = Math.max(0, Math.min(gap - floor, W - LC_W));
    W -= d;
    return gap - d;
  };
  gap1 = shrink(gap1, Math.max(80, fit1));
  gap0 = shrink(gap0, Math.max(96, fit0));
  const xs = [0, cw[0] + gap0, W - cw[2]];
  const cx = xs.map((x, i) => x + cw[i] / 2);
  const node = (k: LcNodeId, y: number) => ({ x: cx[LC_COLUMN_OF[k]], y, w: nw[LC_COLUMN_OF[k]] });
  const nodes = {
    act: node("act", LC_Y_TOP),
    snz: node("snz", LC_Y_BOTTOM),
    set: node("set", LC_Y_TOP),
    slp: node("slp", LC_Y_BOTTOM),
    arc: node("arc", LC_Y_TOP),
    del: node("del", LC_Y_MID),
    wt: node("wt", LC_Y_BOTTOM),
  };
  const right = (n: { x: number; w: number }) => n.x + n.w / 2;
  const left = (n: { x: number; w: number }) => n.x - n.w / 2;
  const bx = Math.round((right(nodes.set) + left(nodes.arc)) / 2);
  const mid0 = (xs[0] + cw[0] + xs[1]) / 2;
  const gapNodes0 = left(nodes.set) - right(nodes.act);
  const gapNodes1 = left(nodes.arc) - right(nodes.set);
  return {
    W,
    groups: xs.map((x, i) => ({ x, w: cw[i], key: LC_GROUP_KEYS[i] })),
    nodes,
    chips: [
      { id: "snztimes", x: cx[0] - 40, y: 112, maxW: null },
      { id: "wake", x: cx[0] + 40, y: 172, maxW: null },
      { id: "snzsleep", x: mid0 + 6, y: LC_Y_BOTTOM - 17, maxW: null },
      { id: "resume", x: mid0, y: LC_Y_MID, maxW: null },
      { id: "sleep", x: cx[1], y: 110, maxW: null },
      { id: "settle", x: (right(nodes.act) + left(nodes.set)) / 2, y: LC_Y_TOP - 25, maxW: gapNodes0 - 8 },
      { id: "cleanup", x: bx, y: LC_Y_TOP - 17, maxW: gapNodes1 - 8 },
      { id: "worktree", x: cx[2], y: (LC_Y_MID + LC_Y_BOTTOM) / 2, maxW: null },
    ],
    junction: [bx, LC_Y_TOP],
    note: [mid0, LC_Y_TOP + 24],
  };
}

/** Every line of the graph for the given values (the cleanup branch ends at the rule's target). */
function lcLines(g: LcGeom, v: LcVals): LcLine[] {
  const n = g.nodes;
  const cx0 = n.act.x;
  const cx1 = n.set.x;
  const top = (k: LcNodeId) => n[k].y - LC_NODE_H / 2;
  const bottom = (k: LcNodeId) => n[k].y + LC_NODE_H / 2;
  const right = (k: LcNodeId) => n[k].x + n[k].w / 2;
  const left = (k: LcNodeId) => n[k].x - n[k].w / 2;
  const tgt = lcTarget(v);
  const [bx, by] = g.junction;
  const ty = n[tgt].y;
  const line = (id: LcEdgeId | null, kind: LcKind, pts: Array<[number, number]>, arrow = true): LcLine => ({
    id,
    kind,
    pts,
    arrow,
  });
  return [
    line("snztimes", "manual", [
      [cx0 - 40, bottom("act")],
      [cx0 - 40, top("snz")],
    ]),
    line("wake", lcEdgeKind("wake", v), [
      [cx0 + 40, top("snz")],
      [cx0 + 40, bottom("act")],
    ]),
    line("snzsleep", lcEdgeKind("snzsleep", v), [
      [right("snz"), LC_Y_BOTTOM],
      [left("slp"), LC_Y_BOTTOM],
    ]),
    line("sleep", lcEdgeKind("sleep", v), [
      [cx1, bottom("set")],
      [cx1, top("slp")],
    ]),
    line("resume", lcEdgeKind("resume", v), [
      [cx1 - 30, top("slp")],
      [cx1 - 30, LC_Y_MID],
      [cx0 + 64, LC_Y_MID],
      [cx0 + 64, bottom("act")],
    ]),
    line("settle", lcEdgeKind("settle", v), [
      [right("act"), LC_Y_TOP - 8],
      [left("set"), LC_Y_TOP - 8],
    ]),
    line(null, "manual", [
      [right("act"), LC_Y_TOP + 10],
      [left("set"), LC_Y_TOP + 10],
    ]),
    line(
      "cleanup",
      lcEdgeKind("cleanup", v),
      [
        [right("set"), LC_Y_TOP],
        [bx, by],
      ],
      false
    ),
    line("cleanup", lcEdgeKind("cleanup", v), [
      [bx, by],
      [bx, ty],
      [left(tgt), ty],
    ]),
    line("worktree", lcEdgeKind("worktree", v), [
      [n.del.x, bottom("del")],
      [n.del.x, top("wt")],
    ]),
  ];
}

const LC_EDGE_ENDS: Record<LcEdgeId, [string, string | null]> = {
  snztimes: ["settings.lcNodeActive", "settings.lcNodeSnoozed"],
  wake: ["settings.lcNodeSnoozed", "settings.lcNodeActive"],
  snzsleep: ["settings.lcNodeSnoozed", "settings.lcNodeAsleep"],
  resume: ["settings.lcNodeAsleep", "settings.lcNodeActive"],
  sleep: ["settings.lcNodeSettled", "settings.lcNodeAsleep"],
  settle: ["settings.lcNodeActive", "settings.lcNodeSettled"],
  cleanup: ["settings.lcNodeSettled", null],
  worktree: ["settings.lcNodeDeleted", "settings.lcNodeWorktree"],
};

const LC_EDGE_Q: Record<LcEdgeId, string> = {
  snztimes: "settings.lcQSnoozeTimes",
  wake: "settings.lcQWake",
  snzsleep: "settings.lcQSnzSleep",
  resume: "settings.lcQResume",
  sleep: "settings.lcQSleep",
  settle: "settings.lcQSettle",
  cleanup: "settings.lcQCleanup",
  worktree: "settings.lcQWorktree",
};

function lcEdgeEnds(id: LcEdgeId, v: LcVals): [string, string] {
  const [from, to] = LC_EDGE_ENDS[id];
  return [t(from), t(to ?? LC_NODE_META[lcTarget(v)].key)];
}

/** Keep-level labels for the protection list and the cleanup pane's link to it. */
const LC_KEEP_LONG: Record<string, string> = {
  "any-local-files": "settings.lcKeepAnyTitle",
  "uncommitted-changes": "settings.lcKeepUncommTitle",
  "tracked-changes": "settings.lcKeepTrackedTitle",
  never: "settings.lcKeepNeverLink",
};
const LC_KEEP_SHORT: Record<string, string> = {
  "any-local-files": "settings.lcKeepAnyShort",
  "uncommitted-changes": "settings.lcKeepUncommShort",
  "tracked-changes": "settings.lcKeepTrackedShort",
  never: "settings.lcKeepNeverTitle",
};

/** Below this much room for the detail pane (heading + four rows) the whole tab scrolls instead. */
const LC_DETAIL_MIN = 260;
/** What cleanup can do with a settled thread: its short label and what it means. */
const LC_ACTIONS: Record<string, readonly [string, string]> = {
  archive_thread: ["settings.wcActArch", "settings.lcOutcomeArchive"],
  delete_thread: ["settings.wcActDel", "settings.lcOutcomeDelete"],
  worktree_only: ["settings.wcActWtOnly", "settings.lcOutcomeWorktree"],
};

/** Between settings sections. */
const SECTION_GAP = 12;
/** Space above and below the text of a settings row. */
const ROW_PAD_Y = 6;
/** Tallest the settings dialog gets: the lifecycle graph and a pane under it need more than `UI.dialogH`. */
const SETTINGS_DIALOG_MAX_H = 1000;
/** The tab bar with its bottom line. */
const SETTINGS_TAB_H = UI.modalBarH;
const SETTINGS_CHROME_FALLBACK_H = UI.modalBarH + SETTINGS_TAB_H;
/** A section title or foot with buttons, which fill it. */
const SECTION_BAR_H = 44;

/** The line above a row of a card. Every row draws one; the card hides the first. */
function topRule(c: ThemePalette): Element {
  return div().absolute().top(0).left(0).right(0).border_t(1).border_color(c.ruleOnPopover);
}

/** The control at the end of a settings row: it fills the row up to its right edge, or keeps the inset. */
type RowEnd = Element | { insetEl: Element };

const rowSwitch = (
  c: ThemePalette,
  id: string,
  on: boolean,
  onToggle: () => void,
  { label, disabled = false }: { label: string; disabled?: boolean }
): RowEnd => ({ insetEl: zedSwitch(c, id, on, onToggle, { label, disabled }) });

/** Controls that touch each other, parted by hairlines of the surface under them. */
function joined(bg: Color, items: Element[]): Element[] {
  return items.map((el, i) => (i > 0 ? el.border_l(1).border_color(bg) : el));
}

/** Flush controls at the end of a row, from the rule above it down. */
function flushEnd(bg: Color, ...items: Element[]): Element {
  return h_flex().flex_none().min_h(UI.btnH).items_stretch().pt(1).children(joined(bg, items));
}

/** Rows on one surface without an outline: the step from the page is its edge. */
function card(c: ThemePalette, body: Element): Element {
  return v_flex().w_full().flex_none().bg(c.popover).overflow_hidden().child(body.mt(-1));
}

function settingsViewport() {
  const host = globalThis as { window?: { viewport_size?: () => { width: number; height: number } } };
  return host.window?.viewport_size?.();
}

function settingsDialogW(): number {
  const vp = settingsViewport();
  return vp ? Math.min(940, (vp.width / hostZoom() - 48) * 0.96) : 940;
}

/**
 * One searchable setting. `title`, `desc`, `alias` are i18n keys; the search matches them in every
 * locale, so a Korean word finds a setting while the UI is English and the other way round.
 * `section` is the card the setting lives in (scrolled to and expanded), `row` the row it flashes,
 * `edge` the lifecycle edge whose pane holds it, `adv` an inner disclosure that must open.
 */
interface SearchEntry {
  tab: TabDef["id"];
  title: string;
  desc?: string | null;
  alias?: string | null;
  section?: string | null;
  row?: string | null;
  edge?: LcEdgeId | null;
  adv?: string | null;
}

/** Card id → title key, for result breadcrumbs. */
const SEARCH_SECTION_TITLE: Record<string, string> = {
  "set-card-sidebar-mode": "settings.cardSidebarModeTitle",
  "set-card-appearance": "settings.cardAppearanceTitle",
  "set-card-sidebar-org": "settings.cardSidebarOrgTitle",
  "set-card-visual-density": "settings.cardVisualDensityTitle",
  "set-card-terminal-safety": "settings.cardTerminalSafetyTitle",
  "set-card-paths-git": "settings.cardPathsGitTitle",
  "set-card-project-rules": "settings.cardProjectRulesTitle",
  "set-card-machines": "settings.cardMachinesTitle",
  "set-card-handoff": "settings.cardHandoffTitle",
  "set-card-agents": "settings.cardAgentsTitle",
  "set-host-utility-bar": "settings.cardHostTitle",
};

/** Setting → title key, to name a change in the undo and redo buttons and their toast. */
const SETTING_TITLE: Record<string, string> = {
  language: "settings.languageTitle",
  showRepoFavicons: "settings.favTitle",
  subtabsPlacement: "settings.subtabsPlacementTitle",
  fileOpenMode: "settings.fileOpenModeTitle",
  boringSidebarEnabled: "settings.boringTitle",
  sidebarProjectGroupingMode: "settings.pgroupTitle",
  boringSidebarMultilineRows: "settings.mlTitle",
  sidebarWorkingShelfEnabled: "settings.wshelfTitle",
  sidebarThreadSortOrder: "settings.tsortTitle",
  timestampFormat: "settings.tsfmtTitle",
  uxGroupAttention: "settings.attnTitle",
  uxHighlightNeedsYou: "settings.hlTitle",
  uxSelectionStyle: "settings.selTitle",
  uxCompactRows: "settings.cmpTitle",
  uxCompactShelfRows: "settings.cmpShelfTitle",
  uxQuietChrome: "settings.quietTitle",
  openFileLinksInPanel: "settings.fileLinksTitle",
  confirmThreadUnpin: "settings.cunpinTitle",
  confirmThreadArchive: "settings.carchTitle",
  confirmThreadDelete: "settings.cdelTitle",
  snoozePresets: "settings.lcQSnoozeTimes",
  snoozeWakePolicy: "settings.lcWakeTitle",
  sidebarAutoSettleAfterDays: "settings.lcSettleDaysTitle",
  sidebarAutoSettleOnMerge: "settings.lcSettlePrTitle",
  sidebarAutoSettleKeepPullRequests: "settings.lcKeepPrTitle",
  childAwaitMode: "settings.lcChildTitle",
  unloadSettledWhenIdle: "settings.lcSleepTitle",
  unloadGraceSeconds: "settings.lcGraceTitle",
  unloadSnoozedWhenIdle: "settings.lcSnzSleepTitle",
  autoResumeOnUnsettle: "settings.lcResumeTitle",
  settledThreadCleanupAction: "settings.lcActionTitle",
  "worktreeCleanup.mode": "settings.lcCleanupTitle",
  "worktreeCleanup.worktreeOnDelete": "settings.lcWtDeleteTitle",
  "worktreeCleanup.worktreeOnClose": "settings.lcWtCloseTitle",
  "worktreeCleanup.worktreeOnMerge": "settings.lcMergedTitle",
  "worktreeCleanup.worktreeSettledAfterDays": "settings.lcSettledDaysTitle",
  "worktreeCleanup.worktreeUnchanged": "settings.lcUnchangedTitle",
  "worktreeCleanup.worktreeKeepWhen": "settings.lcProtectTitle",
  projectsBaseDir: "settings.locProjectsTitle",
  worktreeBaseDir: "settings.locWorktreesTitle",
  scratchBaseDir: "settings.locScratchTitle",
  gitAutoFetchMinutes: "settings.gitAutoFetchTitle",
  projectCleanupOverrides: "settings.cardProjectRulesTitle",
  projectGitAutoFetchOverrides: "settings.cardProjectRulesTitle",
  projectHandoffOverrides: "settings.cardProjectRulesTitle",
  sessionHandoff: "settings.cardHandoffTitle",
};

/** How the undo and redo buttons and their toast look and read. */
const HISTORY_STEP = {
  undo: { icon: "undo-2", label: "common.undo", done: "settings.historyUndone", mac: "⌘Z", key: "Ctrl+Z" },
  redo: { icon: "redo-2", label: "common.redo", done: "settings.historyRedone", mac: "⇧⌘Z", key: "Ctrl+Shift+Z" },
} as const;

const AGENT_TILE_H = 58;
const PROJECT_ICON = 22;
const HO_ADV = "set-ho-adv";

function searchEntries(): SearchEntry[] {
  const d = (section: string, row: string | null, key: string, desc: string | null, alias: string | null = null) => ({
    tab: "display" as const,
    section,
    row,
    title: `settings.${key}`,
    desc: desc ? `settings.${desc}` : null,
    alias: alias ? `settings.${alias}` : null,
  });
  const a = (edge: LcEdgeId | null, row: string | null, key: string, desc: string | null, alias: string | null) => ({
    tab: "automation" as const,
    edge,
    row,
    title: `settings.${key}`,
    desc: desc ? `settings.${desc}` : null,
    alias: alias ? `settings.${alias}` : null,
  });
  const st = (section: string, row: string | null, key: string, desc: string | null, alias: string | null) => ({
    tab: "storage" as const,
    section,
    row,
    title: `settings.${key}`,
    desc: desc ? `settings.${desc}` : null,
    alias: alias ? `settings.${alias}` : null,
  });
  const sy = (
    section: string,
    row: string | null,
    key: string,
    desc: string | null,
    alias: string | null,
    adv: string | null = null
  ) => ({
    tab: "system" as const,
    section,
    row,
    adv,
    title: `settings.${key}`,
    desc: desc ? `settings.${desc}` : null,
    alias: alias ? `settings.${alias}` : null,
  });
  const SM = "set-card-sidebar-mode";
  const AP = "set-card-appearance";
  const SO = "set-card-sidebar-org";
  const VD = "set-card-visual-density";
  const TS = "set-card-terminal-safety";
  const HO = "set-card-handoff";
  return [
    d(SM, null, "cardSidebarModeTitle", "cardSidebarModeSub", "aliasSidebarMode"),
    d(SM, null, "presetSidebarDefaultTitle", "presetSidebarDefaultSub", "aliasSidebarMode"),
    ...SIDEBAR_PRESETS.map((p) => ({
      ...d(SM, null, "", null, "aliasSidebarMode"),
      title: p.titleKey,
      desc: p.subKey,
    })),
    d(AP, "set-appearance", "appearanceTitle", "appearanceDesc", "aliasAppearance"),
    d(AP, "set-language", "languageTitle", "languageDesc", "aliasLanguage"),
    d(AP, "set-fav", "favTitle", "favDesc", "aliasFav"),
    d(AP, "set-fav-refresh", "favRefreshTitle", "favRefreshDesc", "aliasFavRefresh"),
    d(AP, "set-subtabs-placement", "subtabsPlacementTitle", "subtabsPlacementDesc", "aliasFileOpen"),
    d(AP, "set-file-open-mode", "fileOpenModeTitle", "fileOpenModeDesc", "aliasFileOpen"),
    d(SO, "set-boring", "boringTitle", "boringDesc", "aliasGrouping"),
    d(SO, "set-pgroup", "pgroupTitle", "pgroupDesc", "aliasGrouping"),
    d(SO, "set-boring-ml", "mlTitle", "mlDesc", "aliasDensity"),
    d(SO, "set-wshelf", "wshelfTitle", "wshelfDesc"),
    d(SO, "set-tsort", "tsortTitle", "tsortDesc", "aliasSort"),
    d(SO, "set-tsfmt", "tsfmtTitle", "tsfmtDesc", "aliasTime"),
    d(VD, "set-ux-attn", "attnTitle", "attnDesc", "aliasAttention"),
    d(VD, "set-ux-hl", "hlTitle", "hlDesc", "aliasAttention"),
    d(VD, "set-ux-sel", "selTitle", "selDesc"),
    d(VD, "set-ux-cmp", "cmpTitle", "cmpDesc", "aliasDensity"),
    d(VD, "set-ux-cmp-shelf", "cmpShelfTitle", "cmpShelfDesc", "aliasDensity"),
    d(VD, "set-ux-quiet", "quietTitle", "quietDesc", "aliasQuiet"),
    d(TS, "set-filelinks", "fileLinksTitle", "fileLinksDesc", "aliasFileOpen"),
    d(TS, "set-cunpin", "cunpinTitle", "cunpinDesc", "aliasConfirm"),
    d(TS, "set-carch", "carchTitle", "carchDesc", "aliasConfirm"),
    d(TS, "set-cdel", "cdelTitle", "cdelDesc", "aliasConfirm"),
    d(TS, "set-reset-remembered", "resetRemembered", "localPrefsDesc", "aliasRemembered"),
    ...POLICY_PRESETS.map((p) => ({ ...a(null, null, "", null, "aliasPreset"), title: p.titleKey, desc: p.subKey })),
    { ...a("snztimes", null, "", null, "aliasSnooze"), title: LC_EDGE_Q.snztimes },
    a("wake", "set-snooze-wake-policy", "lcWakeTitle", "lcWakeDesc", "aliasSnooze"),
    a("settle", "set-as-days", "lcSettleDaysTitle", "lcSettleDaysDesc", "aliasSettle"),
    a("settle", "set-as-merge", "lcSettlePrTitle", "lcSettlePrDesc", "aliasPr"),
    a("settle", "set-as-keeppr", "lcKeepPrTitle", "lcKeepPrDesc", "aliasPr"),
    a("settle", "set-child-await", "lcChildTitle", "lcChildAutoDesc", "aliasChild"),
    a("sleep", "set-mem-unload", "lcSleepTitle", "lcSleepDesc", "aliasMemory"),
    a("sleep", "set-mem-grace", "lcGraceTitle", "lcGraceDesc", "aliasMemory"),
    a("snzsleep", "set-mem-snz", "lcSnzSleepTitle", "lcSnzSleepDesc", "aliasMemory"),
    a("resume", "set-mem-res", "lcResumeTitle", "lcResumeDesc", null),
    a("cleanup", "set-wcmode", "lcCleanupTitle", "lcCleanupDesc", "aliasCleanup"),
    a("cleanup", "set-wc-act", "lcActionTitle", "lcActionDesc", "aliasCleanup"),
    a("cleanup", "set-wc-stld", "lcSettledDaysTitle", "lcSettledDaysDesc", "aliasCleanup"),
    a("cleanup", "set-wc-mrg", "lcMergedTitle", "lcMergedDesc", "aliasPr"),
    a("cleanup", "set-wc-unch", "lcUnchangedTitle", "lcUnchangedDesc", "aliasCleanup"),
    a("cleanup", null, "lcRunRules", null, "aliasCleanup"),
    a("worktree", "set-wc-del", "lcWtDeleteTitle", "lcWtDeleteDesc", "aliasCleanup"),
    a("worktree", "set-wc-close", "lcWtCloseTitle", "lcWtCloseDesc", "aliasCleanup"),
    a("worktree", "set-wc-keep", "lcProtectTitle", "lcProtectDesc", "aliasCleanup"),
    st("set-card-paths-git", "set-loc-projects", "locProjectsTitle", "locProjectsDesc", "aliasFolders"),
    st("set-card-paths-git", "set-loc-worktrees", "locWorktreesTitle", "locWorktreesDesc", "aliasFolders"),
    st("set-card-paths-git", "set-loc-scratch", "locScratchTitle", "locScratchDesc", "aliasFolders"),
    st("set-card-paths-git", "git-auto-fetch", "gitAutoFetchTitle", "gitAutoFetchDesc", "aliasFetch"),
    st("set-card-project-rules", null, "cardProjectRulesTitle", null, "aliasProjectRules"),
    sy("set-card-machines", null, "cardMachinesTitle", null, "aliasMachines"),
    { ...sy("set-card-machines", null, "", null, "aliasMachines"), title: "projectHome.addMachine" },
    sy(HO, null, "cardHandoffTitle", null, "aliasHandoff"),
    sy(HO, "set-ho-mode", "handoffMode", "handoffModeDesc", "aliasHandoff"),
    sy(HO, "set-ho-disp", "handoffDisposition", "handoffDispositionDesc", "aliasHandoff"),
    sy(HO, "set-ho-scope", "handoffCodeScope", "handoffCodeScopeDesc", "aliasHandoff", HO_ADV),
    sy(HO, "set-ho-cross-agent", "handoffCrossAgent", "handoffCrossAgentDesc", "aliasAgents", HO_ADV),
    sy(HO, "set-ho-gitignored", "handoffGitignoredPolicy", "handoffGitignoredDesc", "aliasHandoff", HO_ADV),
    sy("set-card-agents", null, "cardAgentsTitle", "cardAgentsSub", "aliasAgents"),
    sy("set-host-utility-bar", "set-host", "cardHostTitle", "herdrHostDesc", "aliasHost"),
    sy("set-host-utility-bar", "set-host", "herdrLook", null, "aliasHost"),
    sy("set-host-utility-bar", "set-host", "herdrAlerts", null, "aliasHost"),
  ];
}

/** A searchable entry with its text in both locales, lower-cased once. */
interface SearchDoc {
  e: SearchEntry;
  title: string[];
  alias: string[];
  place: string[];
  desc: string[];
}

function buildSearchDocs(): SearchDoc[] {
  // A key missing from a locale translates to itself; it is not searchable text.
  const both = (key: string | null | undefined): string[] =>
    key
      ? (["en", "ko"] as Locale[])
          .map((loc) => withActiveLocale(loc, () => t(key)))
          .filter((s) => s !== key)
          .map((s) => s.toLowerCase())
      : [];
  return searchEntries().map((e) => {
    const tabKey = SETTINGS_TABS.find((tb) => tb.id === e.tab)?.labelKey;
    const place = [...both(tabKey), ...both(e.section ? SEARCH_SECTION_TITLE[e.section] : null)];
    if (e.edge) for (const k of LC_EDGE_ENDS[e.edge]) place.push(...both(k));
    return { e, title: both(e.title), alias: both(e.alias), place, desc: both(e.desc) };
  });
}

/**
 * Entries matching every word of `query`, best first: the shown title's start, then any title,
 * alias, card or tab, description. Spaces are optional inside a word (‘다크모드’ finds ‘다크 모드’).
 */
function searchSettings(docs: SearchDoc[], query: string): SearchEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const hit = (list: string[], w: string) => list.some((s) => s.includes(w) || s.replace(/\s+/g, "").includes(w));
  const scored: Array<{ e: SearchEntry; score: number; i: number }> = [];
  docs.forEach((doc, i) => {
    let score = 0;
    for (const w of words) {
      const best = doc.title.some((s) => s.startsWith(w))
        ? 100
        : hit(doc.title, w)
          ? 60
          : hit(doc.alias, w)
            ? 40
            : hit(doc.place, w)
              ? 20
              : hit(doc.desc, w)
                ? 10
                : 0;
      if (!best) return;
      score += best;
    }
    scored.push({ e: doc.e, score, i });
  });
  return scored.sort((x, y) => y.score - x.score || x.i - y.i).map((s) => s.e);
}

/** A tab's top-level block, keyed by the card id a search result scrolls to. */
type TabSection = [string, Element];

/** A pill in a section head, which keeps the inset beside flush controls. */
const headPill = (pill: Element): Element => h_flex().flex_none().px(UI.inset).items_center().child(pill);

/** A tab's blocks stacked as one column (the body's scroll list holds the same blocks). */
function sectionsColumn(sections: TabSection[]): Element {
  return v_flex()
    .w_full()
    .gap(12)
    .children(sections.map(([, el]) => el));
}

/** ‘N options · all default’ or ‘N options · 2 changed · A, B’, for a collapsed section. */
function disclosureSummary(items: Array<{ title: string; changed: boolean }>): string {
  const changed = items.filter((it) => it.changed).map((it) => it.title);
  const n = t("settings.sumOptions", { n: items.length });
  return `${n} · ${
    changed.length
      ? t("settings.sumChanged", { n: changed.length, names: changed.join(", ") })
      : t("settings.sumAllDefault")
  }`;
}

export default class KeepSettings extends View {
  _closed!: boolean;
  _keepLayoutRequired!: boolean;
  /** Rebuilds the inputs whose placeholder is translated once the display language changes. */
  _syncPlaceholders!: () => void;
  _tab!: TabDef["id"];
  _targetScope!: string | null;
  agentInspectScope!: string;
  scopeOnlyOverrides!: boolean;
  /** Id of the open machine menu. */
  scopeMenu!: string | null;
  _rc!: SettingsRenderCache | null;
  agentsInfo!: Array<{ installed?: boolean } & Record<string, any>>;
  agentsLoaded!: boolean;
  _agentProbeGen!: number;
  _agentProbeInFlight!: boolean;
  _agentProbeScope!: string | null;
  _iconsRefreshing!: boolean;
  /** What the last "Update now" came to, until the dialog closes. */
  _iconsResult!: ProjectIconRefresh | null;
  cliAgentSet!: Set<string>;
  agentMachine!: string | null;
  agentEntries!: ResolvedMachineAgent[];
  _agentPinLimitHit!: boolean;
  agentGridScroll!: ScrollHandle | null;
  machineNotice!: string | null;
  machineBusy!: Record<string, boolean>;
  confirmRmMachine!: string | null;
  copiedLogin!: string | null;
  copiedKeepdPrompt!: string | null;
  _syncingLocInputs!: boolean;
  _pendingLocEdits!: Map<string, { targetScope: string | null; value: string; cancel: () => void }>;
  projectsDirInput!: InputState;
  worktreeDirInput!: InputState;
  scratchDirInput!: InputState;
  _scope!: ViewScope | null;
  browsingLoc!: BrowsingLocMeta | null;
  browser!: FolderBrowserController;
  handle!: FocusHandle;
  _revealH!: Record<string, number>;
  /** Laid-out height of the dialog chrome (title + nav rows), which the body sits below. */
  _chromeH!: Record<string, number>;
  tabScrolls!: Record<string, ScrollHandle>;
  ddScroll!: ScrollHandle | null;
  /** The machine whose ‘Clear all’ waits for an answer. */
  _locResetScope!: string | null;
  /** A folder that waits for its question to be answered; its field shows the one in force. */
  _locAsked!: { scope: string | null; key: string; value: string } | null;
  /** Lifecycle tab: the edge whose settings the detail pane shows (null = empty pane). */
  _lcSel!: LcEdgeId | null;
  /** Lifecycle tab: the edge the pointer is over (chip or line), drawn thicker. */
  _lcHot!: LcEdgeId | null;
  /** Lifecycle tab: the preset card the pointer is over, previewed on the graph. */
  _lcPeek!: string | null;
  /** What was changed since the dialog opened. */
  history!: SettingsHistory;
  /** The toast after a preset, an undo or a redo. */
  _toast!: { direction: "edit" | "undo" | "redo"; entry: HistoryEntry } | null;
  /** Counts scrolls that finish after a layout; a newer one drops the one still pending. */
  _scrollTurn!: number;
  /** Lifecycle tab measurements: `top` (presets + graph + legend), `body` (area below the chrome). */
  _lcH!: Record<string, number>;
  /** Lifecycle graph probe widths (`col0..2`, `sleep`, `cleanup`), in logical px. */
  _lcTW!: Record<string, number>;
  /** One-shot enter transitions armed by `kickEnter` (true for the first frame only). */
  _enter!: Record<string, boolean>;
  lcGraphScroll!: ScrollHandle | null;
  lcDetailScroll!: ScrollHandle | null;
  /** Settings search: the always-visible field in the dialog head and its result list. */
  searchInput!: InputState;
  searchScroll!: ScrollHandle | null;
  /** Keyboard-selected result index. */
  _searchSel!: number;
  /** EN+KO search text, built on first use. */
  _searchDocs!: SearchDoc[] | null;
  /** Open state of collapsible sections (card id or inner disclosure id), for this dialog session. */
  _open!: Record<string, boolean>;
  /** Row id prefix a search result just opened; the row is marked for a moment. */
  _flash!: string | null;
  _flashCancel!: (() => void) | null;
  /** Card a search result opened, scrolled into view after the next render of its tab. */
  _reveal!: string | null;

  get tab(): TabDef["id"] {
    return this._tab;
  }

  set tab(next: string) {
    this._tab = LEGACY_TAB_MAP[next] || "display";
  }

  get targetMachine(): string | null {
    return this._targetScope && this._targetScope !== LOCAL_SCOPE_ID ? this._targetScope : null;
  }

  set targetMachine(next: string | null) {
    const clean = typeof next === "string" && next.trim() ? next.trim() : null;
    this._targetScope = clean === "local" ? LOCAL_SCOPE_ID : clean;
  }

  _props!: Record<string, any>;

  private liveProps(initial?: Record<string, any> | null): Record<string, any> {
    return overlayProps(this, initial);
  }

  init(_props: Record<string, any> | undefined, cx: AsyncContext): void {
    this._closed = false;
    this._rc = null;
    this._agentProbeInFlight = false;
    this._agentProbeScope = null;
    this._iconsRefreshing = false;
    this._iconsResult = null;
    this._pendingLocEdits = new Map();
    const p = this.liveProps(_props);
    bindPopupEscapeKey(cx);
    this._scope = createViewScope(this, cx, {
      modName: "keep-settings",
      overlay: p?.overlay as string | undefined,
      autoReconnect: false,
    });
    if (!isKeepLayoutActive()) {
      this._keepLayoutRequired = true;
      this.tabScrolls = {};
      this.ddScroll = null;
      this.agentGridScroll = null;
      this.agentEntries = [];
      this._agentPinLimitHit = false;
      this.handle = cx.focus_handle();
      this.handle.focus();
      return;
    }
    this._keepLayoutRequired = false;
    this._tab = LEGACY_TAB_MAP[p.tab || "display"] || "display";
    const rawMachine = typeof p.machine === "string" && p.machine.trim() ? p.machine.trim() : null;
    this._targetScope = rawMachine === "local" ? LOCAL_SCOPE_ID : rawMachine;
    this.agentInspectScope = rawMachine && rawMachine !== "local" ? rawMachine : LOCAL_SCOPE_ID;
    this.scopeOnlyOverrides = false;
    this.scopeMenu = null;
    this.agentsInfo = [];
    this.agentsLoaded = false;
    this._agentProbeGen = 0;
    this.cliAgentSet = new Set<string>();
    this.agentMachine = this._targetScope && this._targetScope !== LOCAL_SCOPE_ID ? this._targetScope : null;
    this.agentEntries =
      getCachedMachineAgents(this.agentMachine) ||
      resolveMachineAgentCatalog(this.agentMachine, [], [], { reconcile: false });
    this._agentPinLimitHit = false;
    this.machineNotice = null;
    this.machineBusy = {};
    this.confirmRmMachine = null;
    this.copiedLogin = null;
    this.copiedKeepdPrompt = null;
    this._syncingLocInputs = false;

    this._locResetScope = null;
    this._locAsked = null;
    this.history = new SettingsHistory((direction, entry) => this.onHistory(direction, entry));
    const initMs = getScopeSettings(this._targetScope);
    const mkLocInput = (key: string, placeholder: string, val: string = initMs[key] || ""): InputState => {
      const inp = newTextInput(
        { value: val, placeholder },
        {
          // Later than a click on this row's buttons, which drop or replace what was typed.
          onBlur: () => {
            const entry = this._pendingLocEdits.get(key);
            if (!entry) {
              this.history.seal();
              return;
            }
            this._scope?.after(200, () => {
              if (this._pendingLocEdits.get(key) !== entry || isInputFocused(inp)) return;
              this._pendingLocEdits.delete(key);
              entry.cancel();
              this.commitLocation(entry.targetScope, key, entry.value);
              this.history.seal();
              this._scope?.notify?.();
            });
          },
        }
      );
      const flushLocInput = (notifyCx: KeepCx | Record<string, any> | null) => {
        if (this._syncingLocInputs || this._closed) return;
        if (!isKeepLayoutActive()) {
          this.cancelPendingLocEdit(key);
          this._keepLayoutRequired = true;
          notifyCx?.notify?.();
          return;
        }
        this.cancelPendingLocEdit(key);
        this.commitLocation(this._targetScope, key, inp.value().trim());
        this.history.seal();
        notifyCx?.notify?.();
      };
      onInputChange(inp, (_e, c2) => {
        if (this._syncingLocInputs || this._closed) return;
        if (!isKeepLayoutActive()) {
          this.cancelPendingLocEdit(key);
          this._keepLayoutRequired = true;
          c2?.notify?.();
          return;
        }
        const targetScope = this._targetScope ?? null;
        const value = inp.value().trim();
        this.cancelPendingLocEdit(key);
        const pendingEntry: { targetScope: string | null; value: string; cancel: () => void } = {
          targetScope,
          value,
          cancel: () => {},
        };
        const cancel =
          this._scope?.after(
            300,
            () => {
              if (this._pendingLocEdits.get(key) !== pendingEntry) return;
              // A folder that needs a question waits until the user is done typing.
              if (isInputFocused(inp) && widenedCleanup(targetScope, { patch: { [key]: value } }).length > 0) return;
              this._pendingLocEdits.delete(key);
              if (!isKeepLayoutActive()) {
                this._keepLayoutRequired = true;
                if (!this._closed) this._scope?.notify?.();
                return;
              }
              this.commitLocation(targetScope, key, value);
              if (!this._closed) this._scope?.notify?.();
            },
            c2
          ) ?? null;
        if (cancel) {
          pendingEntry.cancel = cancel;
          this._pendingLocEdits.set(key, pendingEntry);
        } else {
          this.commitLocation(targetScope, key, value);
        }
        c2?.notify?.();
      });
      inp.on("submit", (_e, c2) => flushLocInput(c2));
      return inp;
    };

    // An empty field names the folder in use as a default, so it never looks like a saved path.
    const mkProjectsDir = (value?: string) =>
      mkLocInput("projectsBaseDir", t("settings.locAuto", { path: "~/workspace" }), value);
    const mkWorktreeDir = (value?: string) =>
      mkLocInput("worktreeBaseDir", t("settings.locDefault", { path: "~/.keep-worktrees" }), value);
    const mkScratchDir = (value?: string) =>
      mkLocInput("scratchBaseDir", t("settings.locDefault", { path: "~/.herdr/scratch" }), value);
    this.projectsDirInput = mkProjectsDir();
    this.worktreeDirInput = mkWorktreeDir();
    this.scratchDirInput = mkScratchDir();
    this.browsingLoc = null;
    this.browser = new FolderBrowserController({ scope: this._scope });
    this.handle = cx.focus_handle();
    this._revealH = {};
    this._chromeH = {};
    this._lcSel = null;
    this._lcHot = null;
    this._lcPeek = null;
    this._lcH = {};
    this._lcTW = {};
    this.lcGraphScroll = ScrollHandle.new();
    this.lcDetailScroll = ScrollHandle.new();
    this._toast = null;
    this._scrollTurn = 0;
    this._enter = {};
    this.searchInput = this.mkSearchInput();
    this._syncPlaceholders = createPlaceholderSync(this._scope, [
      {
        get: () => this.projectsDirInput,
        make: mkProjectsDir,
        set: (next) => {
          this.projectsDirInput = next;
        },
      },
      {
        get: () => this.worktreeDirInput,
        make: mkWorktreeDir,
        set: (next) => {
          this.worktreeDirInput = next;
        },
      },
      {
        get: () => this.scratchDirInput,
        make: mkScratchDir,
        set: (next) => {
          this.scratchDirInput = next;
        },
      },
      {
        get: () => this.searchInput,
        make: (value) => this.mkSearchInput(value),
        set: (next) => {
          this.searchInput = next;
        },
      },
    ]);
    this.searchScroll = ScrollHandle.new();
    this._searchSel = 0;
    this._searchDocs = null;
    this._open = {};
    this._flash = null;
    this._flashCancel = null;
    this._reveal = null;
    this.tabScrolls = Object.fromEntries(SETTINGS_TABS.map((item) => [item.id, ScrollHandle.new()]));
    this.ddScroll = ScrollHandle.new();
    this.agentGridScroll = ScrollHandle.new();
    this.browser.pathInput.on("submit", (_e, _c2) => {
      const target = this.browser.pathInput.value().trim() || "~";
      this._scope?.spawn(async (c3) => this.browser.navigate(target, c3));
    });
    this.handle.focus();
    if (!checking()) {
      const initInspectScope = this.agentInspectScope || LOCAL_SCOPE_ID;
      this._agentProbeInFlight = true;
      this._agentProbeScope = initInspectScope;
      this._scope.spawn(async (c2, isClosed) => {
        try {
          await detectSystemLocale();
          await readHerdrAppearance();
          if (isClosed() || !isKeepLayoutActive()) return;
          await refreshMachinesList();
          if (isClosed() || !isKeepLayoutActive()) return;
          await this.refreshAgentsCheck();
          if (!isClosed()) c2.notify();
        } finally {
          if (this._agentProbeScope === initInspectScope) {
            this._agentProbeInFlight = false;
            this._agentProbeScope = null;
          }
        }
      });
    }
  }

  mkSearchInput(value = ""): InputState {
    const inp = newTextInput({ value, placeholder: t("settings.searchPlaceholder") });
    onInputChange(inp, (_e, c2) => {
      this.scopeMenu = null;
      this._searchSel = 0;
      this.searchScroll?.scroll_to_item?.(0);
      c2?.notify?.();
    });
    return inp;
  }

  /** Switch tab the way the tab bar does (the system tab refreshes machines and agents). */
  selectTab(id: TabDef["id"], c2: Context | null): void {
    if (id !== this._tab) this.flushPendingLocEdits();
    this.scopeMenu = null;
    this._tab = id;
    if (id === "system") {
      this._scope?.spawn(async (c3, isClosed) => {
        await refreshMachinesList();
        if (!this.agentsLoaded) await this.refreshAgentsCheck();
        if (!isClosed()) c3.notify();
      });
    }
    c2?.notify?.();
  }

  /** Clear the query; the dialog stays on the tab it showed before the search. */
  clearSearch(c2: Context | null): void {
    this.searchInput.set_value("");
    this._searchSel = 0;
    c2?.notify?.();
  }

  /**
   * Open a search result where the setting lives: its tab, its card, expanded and
   * scrolled into view, with the row marked briefly. The controls there are the real ones.
   */
  openSearchResult(e: SearchEntry, c2: Context | null): void {
    if (!isKeepLayoutActive()) {
      this._keepLayoutRequired = true;
      c2?.notify?.();
      return;
    }
    this.searchInput.set_value("");
    this._searchSel = 0;
    // A setting hidden by ‘only overrides’ would not be there to land on.
    if (this._targetScope && this.scopeOnlyOverrides) this.scopeOnlyOverrides = false;
    if (e.section) this._open[e.section] = true;
    if (e.adv) this._open[e.adv] = true;
    this._reveal = e.section || null;
    if (e.edge) this.openLcEdge(e.edge);
    else if (e.tab === "automation") this.tabScrolls.automation?.scroll_to_item?.(0);
    this._flashCancel?.();
    this._flash = e.row || null;
    this._flashCancel = this._flash
      ? (this._scope?.after(
          1600,
          () => {
            this._flash = null;
            this._flashCancel = null;
            if (!this._closed) this._scope?.notify?.();
          },
          c2
        ) ?? null)
      : null;
    this.handle.focus();
    this.selectTab(e.tab, c2);
  }

  /** After a result opened a card: scroll it to the top of the body once the tab has rendered. */
  revealSection(order: string[], handle: ScrollHandle | undefined): void {
    const idx = this._reveal ? order.indexOf(this._reveal) : -1;
    this._reveal = null;
    if (idx < 0 || !handle) return;
    this.scrollToTop(handle, idx, order.length - 1);
  }

  /** After a question about folders or ‘Clear all’ was confirmed: the fields still hold the values before it. */
  syncAnsweredLocations(): void {
    const asked = this._locAsked;
    if (asked && String((getScopeSettings(asked.scope) as Record<string, any>)[asked.key] || "") === asked.value) {
      this._locAsked = null;
      this._scope?.spawn(async (c2, isClosed) => {
        // Whatever scope is shown now may follow the one that was changed.
        if (isClosed() || this._pendingLocEdits.has(asked.key)) return;
        this.syncLocationInputsForScope(asked.key);
        c2.notify();
      });
    }
    const scope = this._locResetScope;
    if (!scope || scope !== this._targetScope || this._pendingLocEdits.size > 0 || hasScopeOverride(scope)) return;
    this._locResetScope = null;
    this._scope?.spawn(async (c2, isClosed) => {
      if (isClosed() || this._targetScope !== scope) return;
      this.syncLocationInputsForScope();
      c2.notify();
    });
  }

  syncLocationInputsForScope(onlyKey: string | null = null): void {
    const ms = getScopeSettings(this._targetScope);
    this._syncingLocInputs = true;
    try {
      if (!onlyKey || onlyKey === "projectsBaseDir") this.projectsDirInput?.set_value(ms.projectsBaseDir || "");
      if (!onlyKey || onlyKey === "worktreeBaseDir") this.worktreeDirInput?.set_value(ms.worktreeBaseDir || "");
      if (!onlyKey || onlyKey === "scratchBaseDir") this.scratchDirInput?.set_value(ms.scratchBaseDir || "");
    } finally {
      this._syncingLocInputs = false;
    }
  }

  syncLocationInputsForMachine(onlyKey: string | null = null): void {
    this.syncLocationInputsForScope(onlyKey);
  }

  cancelPendingLocEdit(key?: string): void {
    if (typeof key === "string") {
      const prev = this._pendingLocEdits?.get(key);
      if (prev) {
        this._pendingLocEdits.delete(key);
        prev.cancel?.();
      }
      return;
    }
    for (const [k, entry] of [...(this._pendingLocEdits?.entries() || [])]) {
      this._pendingLocEdits.delete(k);
      entry.cancel?.();
    }
  }

  flushPendingLocEdits(notifyCx: KeepCx | Record<string, any> | null = null): void {
    if (!this._pendingLocEdits || this._pendingLocEdits.size === 0) return;
    if (!isKeepLayoutActive()) {
      this.cancelPendingLocEdit();
      this._keepLayoutRequired = true;
      notifyCx?.notify?.();
      return;
    }
    const entries = [...this._pendingLocEdits.entries()];
    this._pendingLocEdits.clear();
    for (const [key, entry] of entries) {
      entry.cancel?.();
      this.commitLocation(entry.targetScope, key, entry.value);
    }
    notifyCx?.notify?.();
  }

  selectTargetScope(nextScope: string | null, cx: KeepCx | null = null): void {
    if (!isKeepLayoutActive()) {
      this.cancelPendingLocEdit();
      this._keepLayoutRequired = true;
      cx?.notify?.();
      return;
    }
    this.flushPendingLocEdits();
    this._targetScope = nextScope || null;
    this.scopeMenu = null;
    this.browsingLoc = null;
    if (!this._targetScope) this.scopeOnlyOverrides = false;
    if (this._targetScope && this.agentInspectScope !== this._targetScope) {
      const nextMachine = this._targetScope === LOCAL_SCOPE_ID ? null : this._targetScope;
      this.agentInspectScope = this._targetScope;
      this.agentsLoaded = false;
      this.agentsInfo = [];
      this.cliAgentSet = new Set<string>();
      this._agentPinLimitHit = false;
      this.agentMachine = nextMachine;
      this.agentEntries =
        getCachedMachineAgents(nextMachine) || resolveMachineAgentCatalog(nextMachine, [], [], { reconcile: false });
      this._agentProbeGen = (this._agentProbeGen || 0) + 1;
      this._agentProbeScope = null;
    }
    this.syncLocationInputsForScope();
    cx?.notify?.();
  }

  selectTargetMachine(machineName: string | null, cx: KeepCx | null = null): void {
    this.selectTargetScope(machineName || null, cx);
  }

  updateSettings(patch: Partial<KeepSettingsData>, meta?: HistoryMeta): void {
    if (isKeepLayoutActive()) this.history.prefs(() => updateSettings(patch), meta);
  }

  resetSettingKey(key: string): void {
    if (isKeepLayoutActive()) this.history.prefs(() => resetSettingKey(key));
  }

  /** Writes settings of a scope. False while the change waits for the user to confirm it. */
  updateScopeSettings(
    scope: string | null,
    patch: Record<string, any>,
    how?: Parameters<SettingsHistory["edit"]>[2],
    meta?: HistoryMeta
  ): boolean {
    return isKeepLayoutActive() && this.history.edit(scope, { patch }, how, meta);
  }

  resetScopeSettings(scope: string | null, key: string | null): boolean {
    const meta = key === null ? { title: "settings.scopeClearAll" } : undefined;
    return isKeepLayoutActive() && this.history.edit(scope, { reset: key }, undefined, meta);
  }

  /** Undoes or redoes the last change made since the dialog opened. */
  stepHistory(direction: "undo" | "redo", cx: KeepCx | Context | null): void {
    if (!isKeepLayoutActive()) {
      this._keepLayoutRequired = true;
      cx?.notify?.();
      return;
    }
    this.scopeMenu = null;
    const typed = this._pendingLocEdits.size > 0;
    this.flushPendingLocEdits();
    // A folder that was just typed may ask a question of its own.
    if (!typed || !this.history.waiting) this.history[direction]();
    cx?.notify?.();
  }

  onHistory(direction: "edit" | "undo" | "redo", entry: HistoryEntry): void {
    if (direction === "edit") {
      this._scope?.spawn(async () => this.history.updateMachines());
      if (entry.preset) this.showToast(direction, entry);
      else if (this._toast?.direction !== "edit") this._toast = null;
      return;
    }
    this.showToast(direction, entry);
    this._locAsked = null;
    this._scope?.spawn(async (c2, isClosed) => {
      this.history.updateMachines();
      if (isClosed()) return;
      if (this._pendingLocEdits.size === 0) this.syncLocationInputsForScope();
      const { change } = entry;
      if (change.kind === "prefs" && change.after.pinnedAgentsByMachine) {
        syncCachedAgentPins();
        this._agentPinLimitHit = false;
        this.agentEntries =
          getCachedMachineAgents(this.agentMachine) ||
          resolveMachineAgentCatalog(this.agentMachine, this.agentsInfo, Array.from(this.cliAgentSet), {
            reconcile: false,
          });
      }
      c2.notify();
    });
  }

  /** What a change was made to: ‘Git auto-fetch · @gpu-box’. */
  changeName(entry: HistoryEntry): string {
    const { key, project } = changedSetting(entry);
    const scope = entry.change.kind === "scope" ? entry.change.scope : null;
    const parts = [t(entry.title ?? SETTING_TITLE[key] ?? "sidebar.settings")];
    if (entry.detail) parts.push(entry.detail);
    else if (project && !entry.title) parts.push(project.split(/[/\\]/).pop() || project);
    if (scope && this.hasScopeSwitchUi()) parts.push(this.scopeLabel(scope));
    return parts.join(" · ");
  }

  /** Writes a folder, or asks first when Keep may then remove worktrees in it. */
  commitLocation(scope: string | null, key: string, value: string): void {
    // What is typed in one go is saved in pieces, but undone at once.
    const merge = `${key}@${scope ?? ""}`;
    if (this.updateScopeSettings(scope, { [key]: value }, undefined, { merge }) || !isKeepLayoutActive()) return;
    this._locAsked = { scope, key, value };
    if (scope === this._targetScope) this.syncLocationInputsForScope(key);
  }

  setLocationSetting(
    key: string,
    inputRef: InputState | null | undefined,
    val: string | null | undefined,
    cx: KeepCx | null = null
  ): void {
    this.cancelPendingLocEdit(key);
    this.history.seal();
    const clean = String(val || "").trim();
    this._syncingLocInputs = true;
    inputRef?.set_value(clean);
    this._syncingLocInputs = false;
    this.commitLocation(this._targetScope, key, clean);
    cx?.notify?.();
  }

  refreshIcons(cx: Context | null): void {
    if (this._iconsRefreshing) return;
    this._iconsRefreshing = true;
    this._iconsResult = null;
    this._scope?.spawn(async (c2, isClosed) => {
      const result = await refreshProjectIcons();
      if (isClosed()) return;
      this._iconsRefreshing = false;
      this._iconsResult = result;
      c2.notify();
    });
    cx?.notify?.();
  }

  async refreshAgentsCheck(targetScopeOverride: string | null = null): Promise<void> {
    if (!isKeepLayoutActive()) return;
    const inspectScope = targetScopeOverride || this.agentInspectScope || LOCAL_SCOPE_ID;
    this._agentProbeGen = (this._agentProbeGen || 0) + 1;
    const probeGen = this._agentProbeGen;
    const reqMachine = inspectScope === LOCAL_SCOPE_ID ? null : inspectScope;
    if (reqMachine && !getMachineHealth(reqMachine).online) {
      this.agentsInfo = [];
      this.cliAgentSet = new Set<string>();
      this.agentEntries = resolveMachineAgentCatalog(reqMachine, [], [], { reconcile: false });
      this._agentPinLimitHit = false;
      this.agentMachine = reqMachine;
      // Keep agentsLoaded=false so returning to System tab after the host reconnects triggers a fresh probe.
      this.agentsLoaded = false;
      this._agentProbeInFlight = false;
      this._agentProbeScope = null;
      return;
    }
    this.agentsLoaded = false;
    this._agentPinLimitHit = false;
    this._agentProbeInFlight = true;
    this._agentProbeScope = inspectScope;
    try {
      const [kaRes, probeRes] = await Promise.all([
        knownAgents({ on: reqMachine })
          .then((r) => ({ ok: true, list: Array.isArray(r) ? r : [] }))
          .catch(() => ({ ok: false, list: [] as any[] })),
        probeMachineAgents(reqMachine),
      ]);
      if (
        this._closed ||
        !isKeepLayoutActive() ||
        probeGen !== this._agentProbeGen ||
        inspectScope !== (this.agentInspectScope || LOCAL_SCOPE_ID)
      ) {
        return;
      }
      this.agentsInfo = kaRes.list;
      const nextCli = new Set<string>();
      for (const k of probeRes.agents || []) {
        const clean = String(k || "")
          .trim()
          .toLowerCase();
        if (clean) nextCli.add(clean);
      }
      this.cliAgentSet = nextCli;
      this.agentMachine = reqMachine;
      const reconcileMode = kaRes.ok && probeRes.ok ? true : kaRes.ok || probeRes.ok ? "additive" : false;
      this.agentEntries = resolveMachineAgentCatalog(reqMachine, this.agentsInfo, Array.from(nextCli), {
        reconcile: reconcileMode,
        agentBins: probeRes.agentBins,
      });
      this.agentsLoaded = true;
    } finally {
      if (this._agentProbeGen === probeGen && this._agentProbeScope === inspectScope) {
        this._agentProbeInFlight = false;
        this._agentProbeScope = null;
      }
    }
  }

  close(): void | Promise<void> {
    if (isKeepLayoutActive()) {
      this.flushPendingLocEdits();
      this.history?.settle();
      this.history?.updateMachines();
    } else {
      this.cancelPendingLocEdit();
    }
    this._closed = true;
    const closing = this._scope?.close();
    this._scope = null;
    this.projectsDirInput?.release?.();
    this.worktreeDirInput?.release?.();
    this.scratchDirInput?.release?.();
    this.browser?.release?.();
    this.handle?.release?.();
    this.ddScroll?.release?.();
    this.ddScroll = null;
    this.lcGraphScroll?.release?.();
    this.lcGraphScroll = null;
    this.lcDetailScroll?.release?.();
    this.lcDetailScroll = null;
    this._flashCancel?.();
    this._flashCancel = null;
    this.searchInput?.release?.();
    this.searchScroll?.release?.();
    this.searchScroll = null;
    this.agentGridScroll?.release?.();
    this.agentGridScroll = null;
    for (const h of Object.values(this.tabScrolls || {})) {
      h?.release?.();
    }
    this.tabScrolls = {};
    return closing;
  }

  /**
   * Measures the natural inner height (`measureHeight`) and natively transitions height & opacity.
   * Until the first layout the block has no authored height, so it opens at its natural size.
   */
  animatedReveal(
    id: string,
    open: unknown,
    contentEl: Element,
    { duration = 200, opacityDuration = 160 }: { duration?: number; opacityDuration?: number } = {}
  ): Element {
    const isOpen = Boolean(open);
    const measured = measuredHeight(this._revealH, id, -1);
    const inner = measureHeight(v_flex().id(`${id}-inner`).w_full().flex_none(), this._revealH, id, () =>
      Boolean(this._closed)
    ).child(contentEl);

    let outer = div()
      .id(id)
      .w_full()
      .flex_none()
      .overflow_hidden()
      .opacity(isOpen ? 1 : 0)
      .transition("height", { duration, easing: "ease-out" })
      .transition("opacity", { duration: opacityDuration, easing: "ease-out" })
      .child(inner);

    if (!isOpen) outer = outer.h(0);
    else if (measured >= 0) outer = outer.h(measured);
    return outer;
  }

  computeMachinesForScopeUi(): MachineListEntry[] {
    const dStatus = getDaemonStatus();
    const localOnline = dStatus.status === "connected" || checking();
    const list: MachineListEntry[] = [
      {
        scope: LOCAL_SCOPE_ID,
        machineName: null,
        label: t("common.thisComputer"),
        hostLabel: getLocalHostLabel() || t("common.thisComputer"),
        online: localOnline,
      },
    ];
    for (const m of getMachineOptions()) {
      if (!m?.name) continue;
      const health = getMachineHealth(m.name);
      list.push({
        scope: m.name,
        machineName: m.name,
        label: `@${m.name}`,
        hostLabel: m.target || m.name,
        online: health.online,
      });
    }
    return list;
  }

  getMachinesForScopeUi(): MachineListEntry[] {
    return this._rc ? this._rc.machines : this.computeMachinesForScopeUi();
  }

  getScopeSettingsCached(scope: string | null | undefined): ResolvedSettingsData {
    if (!this._rc) return getScopeSettings(scope);
    const cacheKey = scope || "__fleet__";
    let hit = this._rc.scopeSettings.get(cacheKey);
    if (!hit) {
      hit = getScopeSettings(scope);
      this._rc.scopeSettings.set(cacheKey, hit);
    }
    return hit;
  }

  countTotalOverridesCached(scope: string | null | undefined): number {
    if (!scope) return 0;
    if (!this._rc) return countScopeOverrides(scope);
    let hit = this._rc.scopeTotalCounts.get(scope);
    if (hit === undefined) {
      hit = countScopeOverrides(scope);
      this._rc.scopeTotalCounts.set(scope, hit);
    }
    return hit;
  }

  getKeyScopeOverridesCached(
    key: string
  ): Array<{ scope: string; machineName: string | null; label: string; value: any }> {
    if (!this._rc) return getKeyScopeOverrides(key);
    let hit = this._rc.keyOverrides.get(key);
    if (!hit) {
      hit = getKeyScopeOverrides(key);
      this._rc.keyOverrides.set(key, hit);
    }
    return hit;
  }

  getAllProjectsCached(st: KeepState): Array<Record<string, any>> {
    if (!this._rc) return getAllProjects(st);
    if (!this._rc.allProjs) {
      // Pass null settings so remote machines inherit peer-effective and fleet layers in getMachineSettings().
      this._rc.allProjs = getAllProjects(st);
    }
    return this._rc.allProjs;
  }

  scopeLabel(scope: string | null): string {
    if (!scope) return t("settings.scopeAllFull");
    if (scope === LOCAL_SCOPE_ID) return t("common.thisComputer");
    return formatHostLabel(scope);
  }

  /** One settings section: a card headed by its icon, title and description, with its rows below. */
  section(
    c: ThemePalette,
    {
      id,
      icon,
      tone = "blue",
      title,
      hint,
      rightEl = null,
      bodyEl,
      footerEl = null,
      collapse = null,
    }: {
      id: string;
      icon: string;
      tone?: ToneKind;
      title: string;
      hint: string;
      /** Status and controls at the end of the head. */
      rightEl?: Element | null;
      /** A section that folds passes a function, so Tab skips its controls while it is closed. */
      bodyEl: Element | (() => Element);
      footerEl?: Element | null;
      /**
       * An advanced section folds to its head: `summary` replaces the description while folded, and
       * `initial` is the open state the first time the section shows in this dialog.
       */
      collapse?: { summary: string; initial: boolean } | null;
    }
  ): Element {
    if (collapse && !(id in this._open)) this._open[id] = collapse.initial;
    const open = !collapse || this._open[id];
    const body = () => card(c, typeof bodyEl === "function" ? bodyEl() : bodyEl);
    const head = h_flex()
      .w_full()
      .pl(UI.inset)
      .gap(10)
      .items_stretch()
      .bg(c.chrome)
      .when(open, (el) => el.border_b(1).border_color(c.borderSubtle))
      .child(this.sectionIcon(c, icon, tone).self_center())
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .py(ROW_PAD_Y)
          .gap(2)
          .justify_center()
          .child(flexTruncateText(title, { size: UI.fsControl, weight: "semibold", color: c.fg, flex: false }))
          .child(
            div()
              .text_size(UI.fsSub)
              .text_color(c.dim)
              .child(collapse && !open ? collapse.summary : hint)
          )
      )
      .when(Boolean(rightEl), (el) => el.child(h_flex().flex_none().items_stretch().child(rightEl!)))
      .when(Boolean(collapse), (el) =>
        el
          .hover((sh) => sh.bg(c.hover))
          .child(
            svg(I(open ? "chevron-down" : "chevron-right"))
              .size(UI.iconSm)
              .flex_none()
              .self_center()
              .mr(UI.inset)
              .text_color(c.muted)
          )
      );

    return v_flex()
      .id(id)
      .w_full()
      .border_b(1)
      .border_color(c.borderSubtle)
      .overflow_hidden()
      .child(
        collapse
          ? zedDisclosureHeader(head, {
              id: `${id}-toggle`,
              label: t(open ? "settings.discHide" : "settings.discShow", { name: title }),
              expanded: open,
              onToggle: (c2) => {
                this._open[id] = !open;
                c2?.notify?.();
              },
            })
          : head
      )
      .child(
        collapse
          ? zedDisclosureBody(open, () => this.animatedReveal(`${id}-body`, open, body()), `${id}-toggle`)
          : body()
      )
      .when(Boolean(footerEl), (el) =>
        el.child(
          h_flex()
            .w_full()
            .min_h(SECTION_BAR_H)
            .pl(UI.inset)
            .items_stretch()
            .bg(c.chrome)
            .border_t(1)
            .border_color(c.borderSubtle)
            .child(footerEl!)
        )
      );
  }

  /** A label between the rows of a card: the row line above it, and nearer to the rows it names. */
  cardSubhead(c: ThemePalette, spec: Parameters<typeof zedSectionHead>[1]): Element {
    return zedSectionHead(c, { ...spec, asRow: true, spaced: !spec.onToggle })
      .relative()
      .child(topRule(c));
  }

  /** ‘Override’ pill in a machine scope, or the 'Custom · host' jump pill in Fleet Common, for one settings key. */
  scopeBadge(c: ThemePalette, scopeKey: string): Element | null {
    if (!this.hasScopeSwitchUi()) return null;
    if (this._targetScope) {
      return hasScopeOverride(this._targetScope, scopeKey)
        ? zedPill(c, { label: t("settings.scopeBadgeOverride"), size: "xs", tone: "accent" })
        : null;
    }
    const keyOverrides = this.getKeyScopeOverridesCached(scopeKey);
    if (keyOverrides.length === 0) return null;
    const first = keyOverrides[0];
    const lbl = keyOverrides.length === 1 ? first.label : `${first.label} +${keyOverrides.length - 1}`;
    return zedPill(c, {
      id: `set-jump-ov-${scopeKey.replace(/\./g, "-")}`,
      label: t("settings.scopeBadgeCustomOn", { host: lbl }),
      size: "xs",
      tone: "indigo",
      tooltip: t("settings.scopeCustomJumpTip", { host: lbl }),
      onClick: (_e, cx) => this.selectTargetScope(first.scope, cx),
    });
  }

  row(
    c: ThemePalette,
    idPrefix: string,
    title: string,
    desc: string | null | undefined,
    control: RowEnd,
    {
      resetAction = null,
      resetTip = null,
      dimOff = false,
      indent = 0,
      highlightNeeds = true,
      bg = null,
      scopeKey = null,
      stacked = false,
      extraBadges = null,
      warn = false,
    }: {
      resetAction?: ((ev: ClickEvent, cx: Context) => void) | null;
      resetTip?: string | null;
      dimOff?: boolean;
      /** Extra left inset of a row that depends on the one above it. */
      indent?: number;
      highlightNeeds?: boolean;
      bg?: Color | null;
      scopeKey?: string | null;
      stacked?: boolean;
      extraBadges?: Element | null;
      warn?: boolean;
    } = {}
  ): Element {
    const showScopeUi = this.hasScopeSwitchUi();
    const inMachineScope = Boolean(this._targetScope);
    const scopeHasOv = Boolean(
      scopeKey && showScopeUi && inMachineScope && hasScopeOverride(this._targetScope, scopeKey)
    );

    const showReset = Boolean(resetAction);
    // The row a search result opened stays marked for a moment so the eye lands on it.
    const flash = this._flash === idPrefix;
    const railColor: Color = flash ? c.accent : warn ? c.blocked : scopeHasOv ? c.accent : "#00000000";

    const rowBg: Color = flash ? c.selected : warn ? c.blockedSurface : scopeHasOv ? c.accentSurface : bg || c.popover;

    // A value that has no effect here, or that a machine only inherits, steps back a tone.
    const titleColor: Color =
      highlightNeeds && dimOff ? c.dim : inMachineScope && scopeKey && !scopeHasOv && showScopeUi ? c.muted : c.fg;

    const badgeItems: Element[] = [];
    const scopePill = scopeKey ? this.scopeBadge(c, scopeKey) : null;
    if (scopePill) badgeItems.push(scopePill);
    if (extraBadges) badgeItems.push(extraBadges);

    const resetSlot = div()
      .id(`${idPrefix}-reset-slot`)
      .w(UI.dlgHeadH)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .opacity(showReset ? 1 : 0)
      .transition("opacity", { duration: 150, easing: "ease-out" })
      .child(
        showReset
          ? zedIconBtn(c, {
              id: `${idPrefix}-reset`,
              icon: "rotate-ccw",
              tip: resetTip || (scopeHasOv ? t("settings.scopeRevertToCommon") : t("common.resetToDefault")),
              size: UI.dlgHeadH,
              flush: true,
              onClick: resetAction!,
            })
          : svg(I("rotate-ccw")).size(UI.icon).text_color(c.muted)
      );

    const titleLine = h_flex()
      .w_full()
      .min_w(0)
      .gap(6)
      .items_center()
      .flex_wrap()
      .child(div().text_size(UI.fsControl).text_color(titleColor).child(title))
      .children(badgeItems);

    const text = v_flex()
      .flex_1()
      .min_w(0)
      .py(ROW_PAD_Y)
      .gap(2)
      .justify_center()
      .child(titleLine)
      .when(Boolean(desc), (el) => el.child(div().text_size(UI.fsSub).text_color(c.dim).child(desc!)));
    const line = h_flex()
      .w_full()
      .min_w(0)
      .pl(UI.inset + indent)
      .gap(12)
      .items_stretch()
      .child(text);
    const end =
      "insetEl" in control
        ? h_flex().flex_none().pl(6).pr(UI.inset).items_center().child(control.insetEl)
        : stacked
          ? control
          : h_flex().flex_none().pr(UI.inset).items_center().child(control);
    const innerBody = stacked
      ? v_flex().flex_1().min_w(0).child(line.child(resetSlot)).child(end)
      : line.flex_1().child(h_flex().flex_none().items_stretch().child(resetSlot).child(end));

    return h_flex()
      .id(`${idPrefix}-row`)
      .w_full()
      .min_h(40)
      .items_stretch()
      .relative()
      .child(topRule(c))
      .bg(rowBg)
      .child(innerBody)
      .child(div().absolute().left(0).top(0).bottom(0).w(2).bg(railColor));
  }

  hasScopeSwitchUi(): boolean {
    if (this._rc) return this._rc.hasScopeSwitchUi;
    return this.getMachinesForScopeUi().length > 1 || hasScopeOverride(LOCAL_SCOPE_ID);
  }

  /**
   * The one machine choice of Settings, "Applies to: X": in the tab bar when it governs the whole tab, in the
   * section head when it governs that section. Blue only while something other than the default is chosen.
   */
  renderScopeMenu(
    c: ThemePalette,
    {
      id,
      label,
      current,
      all,
      apart = false,
      onPick,
    }: {
      id: string;
      label: string;
      current: string | null;
      /** Its machine differs from the other choice on the tab: an icon and a stronger label say so. */
      apart?: boolean;
      /** Offers the settings all machines share; their overrides are counted beside each machine. */
      all: boolean;
      onPick: (scope: string | null, cx: Context) => void;
    }
  ): Element {
    const machines = this.getMachinesForScopeUi();
    const value = machines.find((m) => m.scope === current)?.label ?? t("settings.scopeAll");
    const open = this.scopeMenu === id;
    const chosen = current !== (all ? null : LOCAL_SCOPE_ID);
    const pick = (scope: string | null, cx: Context) => {
      this.scopeMenu = null;
      onPick(scope, cx);
      cx.notify();
    };
    const trigger = zedInteractive(
      h_flex()
        .flex_none()
        .h_full()
        .px(UI.inset)
        .gap(6)
        .items_center()
        .bg(open ? c.hover : chosen ? c.selected : c.raised)
        .hover((sh) => sh.bg(c.hover))
        .when(apart, (el) =>
          el.child(
            svg(I(machineIcon(current === LOCAL_SCOPE_ID ? null : current)))
              .size(UI.iconSm)
              .flex_none()
              .text_color(chosen ? c.accentText : c.fg)
          )
        )
        .child(
          div()
            .flex_none()
            .text_size(UI.fsControl)
            .text_color(apart ? c.fg : c.muted)
            .whitespace_nowrap()
            .child(`${label}:`)
        )
        .child(
          div()
            .max_w(180)
            .overflow_hidden()
            .child(
              flexTruncateText(value, {
                size: UI.fsControl,
                weight: "medium",
                color: chosen ? c.accentText : c.fg,
                flex: false,
              })
            )
        )
        .child(
          svg(I(open ? "chevron-up" : "chevron-down"))
            .size(UI.iconSm)
            .flex_none()
            .text_color(c.muted)
        ),
      {
        id: `${id}-dd-btn`,
        role: "button",
        label: `${label}: ${value}`,
        meta: { expanded: open },
        onClick: (_e, c2) => {
          this.scopeMenu = open ? null : id;
          c2.notify();
        },
      }
    );
    const popup = Popup.new(`${id}-dd`, trigger).flex_none().h_full().anchor("top_right");
    if (!open) return popup;
    const rows = machines.map((m) => {
      const n = all ? this.countTotalOverridesCached(m.scope) : 0;
      return zedMenuRow(c, {
        id: `${id}-dd-${m.machineName || "local"}`,
        label: m.label,
        icon: div().size(UI.icon).flex_none().flex().items_center().justify_center().child(this.machineDot(c, m)),
        trailing: n > 0 ? t("settings.scopeBadgeCustomCount", { count: n }) : null,
        tooltip: m.hostLabel,
        selectable: true,
        current: current === m.scope,
        onClick: (_e, c2) => pick(m.scope, c2),
      });
    });
    return popup.content(
      div()
        .pt(4)
        .child(
          zedFloatCard(c, {
            id: `${id}-dd-menu`,
            width: 280,
            elevation: "popup",
            child: zedScrollRegion(v_flex().w_full().max_h(260), `${id}-dd-scroll`, this.ddScroll, {
              trackScroll: true,
              bar: "fit",
              children: [
                zedMenuList([
                  all &&
                    zedMenuRow(c, {
                      id: `${id}-dd-all`,
                      label: t("settings.scopeAllFull"),
                      icon: "server",
                      tooltip: t("settings.scopeAllHint"),
                      selectable: true,
                      current: current == null,
                      onClick: (_e, c2) => pick(null, c2),
                    }),
                  ...rows,
                ]),
              ],
            }),
          })
        )
    );
  }

  /** The machine whose settings a section edits, for the end of that section's title. */
  renderScopeControl(c: ThemePalette): Element | null {
    if (!this.hasScopeSwitchUi()) return null;
    return this.renderScopeMenu(c, {
      id: "set-scope",
      label: t("settings.appliesTo"),
      current: this._targetScope,
      all: true,
      onPick: (scope, c2) => this.selectTargetScope(scope, c2),
    });
  }

  /** The same for a tab it governs from the top: Tab reaches it before the rows built ahead of the title. */
  renderTabScope(c: ThemePalette): Element | null {
    return zedFocusOrder(-1, () => this.renderScopeControl(c));
  }

  machineDot(c: ThemePalette, m: MachineListEntry): Element {
    return div()
      .size(6)
      .flex_none()
      .rounded_full()
      .bg(c[machineTone({ online: m.online })]);
  }

  renderScopeBanner(c: ThemePalette, tabKeys: readonly string[]): Element | null {
    if (!this._targetScope) return null;
    const tabCnt = countScopeOverrides(this._targetScope, tabKeys);
    const totalCnt = this.countTotalOverridesCached(this._targetScope);
    return h_flex()
      .id("set-scope-banner")
      .w_full()
      .pl(UI.inset)
      .bg(c.accentSurface)
      .items_stretch()
      .justify_between()
      .gap(10)
      .flex_wrap()
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .min_h(42)
          .gap(8)
          .items_center()
          .child(zedPill(c, { label: this.scopeLabel(this._targetScope), tone: "accent", size: "xs" }))
          .child(flexTruncateText(t("settings.scopeEditingBanner"), { size: UI.fsSub, color: c.fg, flex: false }))
      )
      .child(
        h_flex()
          .flex_none()
          .min_h(UI.btnH)
          .items_stretch()
          .child(
            zedBtn(c, {
              id: "set-scope-only-ov",
              label: t("settings.scopeOverridesOnly", { count: tabCnt }),
              size: "xs",
              flush: true,
              variant: this.scopeOnlyOverrides ? "primary" : "default",
              onClick: (_e, c2) => {
                this.scopeOnlyOverrides = !this.scopeOnlyOverrides;
                c2.notify();
              },
            })
          )
          .when(totalCnt > 0 || hasScopeOverride(this._targetScope), (el) =>
            el.child(
              zedBtn(c, {
                id: "set-scope-reset",
                label: t("settings.scopeClearAll"),
                icon: "rotate-ccw",
                size: "xs",
                flush: true,
                onClick: (_e, c2) => {
                  // What was just typed belongs to the values that go.
                  this.cancelPendingLocEdit();
                  if (!this.resetScopeSettings(this._targetScope, null)) this._locResetScope = this._targetScope;
                  this.syncLocationInputsForScope();
                  c2?.notify?.();
                },
              })
                .border_l(1)
                .border_color(c.accentSurface)
            )
          )
          .child(
            zedBtn(c, {
              id: "set-scope-back-all",
              label: t("settings.scopeBackToAll"),
              size: "xs",
              flush: true,
              onClick: (_e, c2) => this.selectTargetScope(null, c2),
            })
              .border_l(1)
              .border_color(c.accentSurface)
          )
      );
  }

  renderOfflineBanner(c: ThemePalette): Element | null {
    const m = this.targetMachine;
    if (!m) return null;
    const h = getMachineHealth(m);
    if (!h.known || h.online) return null;
    return zedNotice(c, {
      id: "set-scope-offline-notice",
      text: t("settings.scopeMachineNoticeOffline", { host: formatHostLabel(m) }),
    });
  }

  getActiveSidebarPreset(s: KeepSettingsData): string | null {
    const matches = (patch: Record<string, any>) => Object.entries(patch).every(([k, v]) => s[k] === v);
    if (matches(SIDEBAR_DEFAULT_PATCH)) return "default";
    return SIDEBAR_PRESETS.find((p) => matches(p.patch))?.id ?? null;
  }

  getActivePolicyPreset(ms: KeepSettingsData): string | null {
    return POLICY_PRESETS.find((p) => lcPatchDiff(ms, p.patch).length === 0)?.id ?? null;
  }

  /** A layout drawn small, in neutral tones: only the selected row and a waiting thread carry color. */
  renderMiniSidebarPreview(c: ThemePalette, id: (typeof SIDEBAR_PRESETS)[number]["id"]): Element {
    const bar = (color: Color, w: number, h = 3) => div().h(h).w(w).bg(color).flex_none();
    // Mixed from the surface under them, so the lines show equally on a plain, tinted or dark one.
    const title = (surface: Color) => mixHex(surface, c.fg, 0.36);
    const detail = (surface: Color) => mixHex(surface, c.fg, 0.2);
    // A card is three lines tall, a row of By project two and a compact row one, as in the sidebar.
    const row = (
      w: number,
      { sel = false, attn = false, fill = false, card = false, two = false, indent = 0 } = {}
    ) => {
      const surface = sel ? c.selected : fill ? c.blockedSurface : c.chrome;
      return v_flex()
        .ml(indent)
        .pl(6)
        .pr(4)
        .py(card ? 3 : 2)
        .gap(2)
        .bg(surface)
        .when(card, (el) => el.child(bar(detail(surface), 14, 2)))
        .child(
          h_flex()
            .gap(4)
            .items_center()
            .child(bar(sel ? c.fg : title(surface), w))
            .when(attn, (el) => el.child(div().size(4).rounded_full().bg(c.blocked).flex_none()))
        )
        .when(card || two, (el) => el.child(bar(detail(surface), 22, 2)));
    };
    // A project's icon and name, in the tone of a heading; its threads start to the right of the name.
    const group = (w: number) =>
      h_flex()
        .px(4)
        .py(1)
        .gap(4)
        .items_center()
        .child(bar(c.muted, 6, 6))
        .child(bar(c.muted, w));
    // The same threads in every layout, so only the layout differs: the second one waits for the user.
    const [open, waits, third] = [
      (o = {}) => row(44, { ...o, sel: true }),
      (o = {}) => row(36, { ...o, attn: true }),
      (o = {}) => row(48, o),
    ];
    const attention = () => h_flex().px(6).pt(2).pb(1).child(bar(c.blocked, 26));
    const rule = () => div().w_full().border_t(1).border_color(c.borderStrong);
    // Working threads sit in their own shelf at the bottom edge.
    const shelf = (...widths: number[]) => [
      div().flex_1(),
      rule(),
      h_flex().px(6).pt(2).pb(1).child(bar(c.muted, 20)),
      ...widths.map((w) => row(w)),
    ];

    const rows: Record<typeof id, () => Element[]> = {
      inbox: () => [attention(), waits({ card: true, fill: true }), open({ card: true }), ...shelf(40)],
      projects: () => [
        attention(),
        waits({ two: true, fill: true }),
        group(28),
        open({ two: true, indent: 12 }),
        group(34),
        third({ two: true, indent: 12 }),
      ],
      compact: () => [
        group(28),
        open({ indent: 12 }),
        waits({ indent: 12 }),
        group(34),
        third({ indent: 12 }),
        row(30, { indent: 12 }),
        group(24),
        row(40, { indent: 12 }),
      ],
    };

    return v_flex()
      .w_full()
      .h(74)
      .bg(c.background)
      .border_1()
      .border_color(c.borderSubtle)
      .overflow_hidden()
      .child(
        h_flex()
          .w_full()
          .h(10)
          .px(5)
          .gap(2)
          .bg(c.chrome)
          .border_b(1)
          .border_color(c.borderSubtle)
          .items_center()
          .children([0, 1, 2].map(() => div().size(3).rounded_full().bg(detail(c.chrome))))
      )
      .child(
        h_flex()
          .flex_1()
          .min_h(0)
          .w_full()
          .child(
            v_flex().w("46%").h_full().bg(c.chrome).border_r(1).border_color(c.borderSubtle).py(2).children(rows[id]())
          )
          .child(
            v_flex()
              .flex_1()
              .h_full()
              .p(6)
              .gap(4)
              .children([46, 54, 32].map((w) => bar(detail(c.background), w)))
          )
      );
  }

  renderDisplayTab(c: ThemePalette, s: KeepSettingsData): Element {
    return sectionsColumn(this.displaySections(c, s));
  }

  /** Display tab cards, keyed by card id (the order the body scrolls through). */
  displaySections(c: ThemePalette, s: KeepSettingsData): TabSection[] {
    const hl = Boolean(s.uxHighlightNeedsYou);
    const appearance = getHerdrAppearance();
    const activeSidebarPreset = this.getActiveSidebarPreset(s);
    const projectGrouped = Boolean(s.boringSidebarEnabled);

    const sidebarModeCard = this.section(c, {
      id: "set-card-sidebar-mode",
      icon: "sidebar",
      title: t("settings.cardSidebarModeTitle"),
      hint: t("settings.cardSidebarModeSub"),
      // The cards show a chosen preset. The default and a mix of values have no card, so the head names them.
      rightEl: h_flex()
        .items_stretch()
        .when(activeSidebarPreset === "default" || !activeSidebarPreset, (el) =>
          el.child(
            headPill(
              zedPill(c, {
                id: "set-preset-sidebar-state",
                label: t(activeSidebarPreset ? "settings.presetSidebarDefaultTitle" : "settings.presetSidebarCustom"),
                size: "xs",
              })
            )
          )
        )
        .when(activeSidebarPreset !== "default", (el) =>
          el.child(
            zedBtn(c, {
              id: "set-preset-sidebar-default",
              label: t("common.resetToDefault"),
              icon: "rotate-ccw",
              flush: true,
              onClick: (_e, c2) => {
                this.updateSettings(SIDEBAR_DEFAULT_PATCH, { title: "settings.presetSidebarDefaultTitle" });
                c2.notify();
              },
            })
          )
        ),
      bodyEl: h_flex()
        .w_full()
        .items_stretch()
        .children(
          SIDEBAR_PRESETS.map((p, i) => {
            const on = activeSidebarPreset === p.id;
            return zedTile(
              c,
              v_flex()
                .relative()
                .flex_1()
                .min_w(0)
                .px(UI.inset)
                .py(8)
                .gap(8)
                .when(i > 0, (el) => el.border_l(1).border_color(c.ruleOnPopover))
                .child(this.renderMiniSidebarPreview(c, p.id))
                .child(
                  v_flex()
                    .w_full()
                    .gap(1)
                    .child(
                      h_flex()
                        .w_full()
                        .gap(6)
                        .items_center()
                        .child(
                          flexTruncateText(t(p.titleKey), {
                            size: UI.fsControl,
                            weight: on ? "semibold" : "medium",
                            color: on ? c.accentText : c.fg,
                          })
                        )
                        .when(on, (el) =>
                          el.child(svg(I("check")).size(UI.iconSm).flex_none().text_color(c.accentText))
                        )
                    )
                    .child(flexTruncateText(t(p.subKey), { size: UI.fsSub, color: c.dim, flex: false }))
                ),
              {
                id: `set-preset-sidebar-${p.id}`,
                on,
                label: t(p.titleKey),
                onClick: (_e, c2) => {
                  this.updateSettings(p.patch, { title: p.titleKey });
                  c2.notify();
                },
              }
            ).when(!on, (el) => el.bg(c.chrome));
          })
        ),
    });

    const iconsCheckedAt = lastProjectIconCheck();
    const iconsStatus =
      (this._iconsResult && `${projectIconRefreshText(this._iconsResult)}.`) ||
      (iconsCheckedAt ? t("settings.favRefreshLast", { age: formatSinceAge(iconsCheckedAt) }) : null);
    const appearanceCard = this.section(c, {
      id: "set-card-appearance",
      icon: "palette",
      tone: "violet",
      title: t("settings.cardAppearanceTitle"),
      hint: t("settings.cardAppearanceSub"),
      bodyEl: v_flex()
        .w_full()
        .gap(0)
        .child(
          this.row(
            c,
            "set-appearance",
            t("settings.appearanceTitle"),
            t("settings.appearanceDesc"),
            zedSeg(
              c,
              "appearance",
              [
                { value: "system", label: t("lang.system") },
                { value: "dark", label: t("settings.appearanceDark") },
                { value: "light", label: t("settings.appearanceLight") },
              ],
              appearance,
              (v, c2) => {
                c2.spawn(async (c3) => {
                  await this.history.appearance(v);
                  c3.notify();
                });
              }
            ),
            {
              highlightNeeds: hl,
              resetAction:
                appearance !== "system"
                  ? (_e, c2) => {
                      c2.spawn(async (c3) => {
                        await this.history.appearance("system");
                        c3.notify();
                      });
                    }
                  : null,
            }
          )
        )
        .child(
          this.row(
            c,
            "set-language",
            t("settings.languageTitle"),
            t("settings.languageDesc"),
            zedSeg(
              c,
              "lang",
              [
                { value: "system", label: t("lang.system") },
                { value: "en", label: t("lang.en") },
                { value: "ko", label: t("lang.ko") },
              ],
              getLanguageSetting(),
              (v) => this.updateSettings({ language: v })
            ),
            {
              highlightNeeds: hl,
              resetAction:
                getLanguageSetting() !== DEFAULT_SETTINGS.language ? () => this.resetSettingKey("language") : null,
            }
          )
        )
        .child(
          this.row(
            c,
            "set-fav",
            t("settings.favTitle"),
            t("settings.favDesc"),
            rowSwitch(
              c,
              "set-fav",
              s.showRepoFavicons !== false,
              () => this.updateSettings({ showRepoFavicons: !(s.showRepoFavicons !== false) }),
              { label: t("settings.favTitle") }
            ),
            {
              highlightNeeds: hl,
              resetAction:
                (s.showRepoFavicons !== false) !== DEFAULT_SETTINGS.showRepoFavicons
                  ? () => this.resetSettingKey("showRepoFavicons")
                  : null,
            }
          )
        )
        .child(
          this.row(
            c,
            "set-fav-refresh",
            t("settings.favRefreshTitle"),
            [t("settings.favRefreshDesc"), iconsStatus].filter(Boolean).join(" "),
            flushEnd(
              c.popover,
              zedBtn(c, {
                id: "set-fav-refresh-now",
                label: t(this._iconsRefreshing ? "settings.agentChecking" : "settings.favRefreshNow"),
                icon: "refresh-cw",
                flush: true,
                busy: this._iconsRefreshing,
                disabled: s.showRepoFavicons === false,
                onClick: (_e, c2) => this.refreshIcons(c2),
              })
            ),
            { highlightNeeds: hl, indent: 12, dimOff: s.showRepoFavicons === false }
          )
        )
        .child(
          this.row(
            c,
            "set-subtabs-placement",
            t("settings.subtabsPlacementTitle"),
            t("settings.subtabsPlacementDesc"),
            zedSeg(
              c,
              "set-subtabs-placement-seg",
              [
                { value: "auto", label: t("settings.subtabsPlacementAuto") },
                { value: "header", label: t("settings.subtabsPlacementHeader") },
                { value: "overlay", label: t("settings.subtabsPlacementOverlay") },
              ],
              s.subtabsPlacement === "header" || s.subtabsPlacement === "overlay" ? s.subtabsPlacement : "auto",
              (v: string) =>
                this.updateSettings({
                  subtabsPlacement: v === "header" || v === "overlay" ? v : "auto",
                })
            ),
            {
              highlightNeeds: hl,
              resetAction:
                (s.subtabsPlacement || "auto") !== DEFAULT_SETTINGS.subtabsPlacement
                  ? () => this.resetSettingKey("subtabsPlacement")
                  : null,
            }
          )
        )
        .child(
          this.row(
            c,
            "set-file-open-mode",
            t("settings.fileOpenModeTitle"),
            t("settings.fileOpenModeDesc"),
            zedSeg(
              c,
              "set-file-open-mode-seg",
              [
                { value: "full", label: t("settings.fileOpenModeFull") },
                { value: "split", label: t("settings.fileOpenModeSplit") },
              ],
              s.fileOpenMode === "split" ? "split" : "full",
              (v: string) =>
                this.updateSettings({
                  fileOpenMode: v === "split" ? "split" : "full",
                })
            ),
            {
              highlightNeeds: hl,
              resetAction:
                (s.fileOpenMode || "full") !== DEFAULT_SETTINGS.fileOpenMode
                  ? () => this.resetSettingKey("fileOpenMode")
                  : null,
            }
          )
        ),
    });

    const needsGrouping = () =>
      projectGrouped
        ? null
        : div()
            .text_size(UI.fsSub)
            .text_color(c.dim)
            .child(`· ${t("settings.needsGrouping")}`);
    const sidebarOrgCard = this.section(c, {
      id: "set-card-sidebar-org",
      icon: "sidebar",
      title: t("settings.cardSidebarOrgTitle"),
      hint: t("settings.cardSidebarOrgSub"),
      bodyEl: v_flex()
        .w_full()
        .gap(0)
        .child(
          this.row(
            c,
            "set-boring",
            t("settings.boringTitle"),
            t("settings.boringDesc"),
            rowSwitch(
              c,
              "set-boring",
              Boolean(s.boringSidebarEnabled),
              () => this.updateSettings({ boringSidebarEnabled: !s.boringSidebarEnabled }),
              { label: t("settings.boringTitle") }
            ),
            {
              highlightNeeds: hl,
              resetAction:
                Boolean(s.boringSidebarEnabled) !== DEFAULT_SETTINGS.boringSidebarEnabled
                  ? () => this.resetSettingKey("boringSidebarEnabled")
                  : null,
            }
          )
        )
        .child(
          this.row(
            c,
            "set-pgroup",
            t("settings.pgroupTitle"),
            t("settings.pgroupDesc"),
            zedSeg(
              c,
              "pgroup",
              [
                { value: "repository", label: t("settings.pgroupRepo") },
                { value: "repository_path", label: t("settings.pgroupRepoPath") },
                { value: "separate", label: t("settings.pgroupSep") },
              ],
              s.sidebarProjectGroupingMode || "repository",
              (v) => this.updateSettings({ sidebarProjectGroupingMode: v }),
              { enabled: projectGrouped }
            ),
            {
              dimOff: !projectGrouped,
              indent: 20,
              extraBadges: needsGrouping(),
              highlightNeeds: true,
              resetAction:
                (s.sidebarProjectGroupingMode || "repository") !== DEFAULT_SETTINGS.sidebarProjectGroupingMode
                  ? () => this.resetSettingKey("sidebarProjectGroupingMode")
                  : null,
            }
          )
        )
        .child(
          this.row(
            c,
            "set-boring-ml",
            t("settings.mlTitle"),
            t("settings.mlDesc"),
            rowSwitch(
              c,
              "set-boring-ml",
              Boolean(s.boringSidebarMultilineRows),
              () => this.updateSettings({ boringSidebarMultilineRows: !s.boringSidebarMultilineRows }),
              { label: t("settings.mlTitle"), disabled: !projectGrouped }
            ),
            {
              dimOff: !projectGrouped,
              indent: 20,
              extraBadges: needsGrouping(),
              highlightNeeds: true,
              resetAction:
                Boolean(s.boringSidebarMultilineRows) !== DEFAULT_SETTINGS.boringSidebarMultilineRows
                  ? () => this.resetSettingKey("boringSidebarMultilineRows")
                  : null,
            }
          )
        )
        .child(
          this.row(
            c,
            "set-wshelf",
            t("settings.wshelfTitle"),
            t("settings.wshelfDesc"),
            rowSwitch(
              c,
              "set-wshelf",
              s.sidebarWorkingShelfEnabled !== false,
              () => this.updateSettings({ sidebarWorkingShelfEnabled: !(s.sidebarWorkingShelfEnabled !== false) }),
              { label: t("settings.wshelfTitle") }
            ),
            {
              highlightNeeds: hl,
              resetAction:
                (s.sidebarWorkingShelfEnabled !== false) !== DEFAULT_SETTINGS.sidebarWorkingShelfEnabled
                  ? () => this.resetSettingKey("sidebarWorkingShelfEnabled")
                  : null,
            }
          )
        )
        .child(
          this.row(
            c,
            "set-tsort",
            t("settings.tsortTitle"),
            t("settings.tsortDesc"),
            zedSeg(
              c,
              "tsort",
              [
                { value: "updated_at", label: t("settings.tsortActivity") },
                { value: "created_at", label: t("settings.tsortCreated") },
              ],
              s.sidebarThreadSortOrder || "updated_at",
              (v) => this.updateSettings({ sidebarThreadSortOrder: v })
            ),
            {
              highlightNeeds: hl,
              resetAction:
                (s.sidebarThreadSortOrder || "updated_at") !== DEFAULT_SETTINGS.sidebarThreadSortOrder
                  ? () => this.resetSettingKey("sidebarThreadSortOrder")
                  : null,
            }
          )
        )
        .child(
          this.row(
            c,
            "set-tsfmt",
            t("settings.tsfmtTitle"),
            t("settings.tsfmtDesc"),
            zedSeg(
              c,
              "tsfmt",
              [
                { value: "relative", label: t("settings.tsfmtRelative") },
                { value: "12h", label: t("settings.tsfmt12h") },
                { value: "24h", label: t("settings.tsfmt24h") },
              ],
              s.timestampFormat || "relative",
              (v) => this.updateSettings({ timestampFormat: v })
            ),
            {
              highlightNeeds: hl,
              resetAction:
                (s.timestampFormat || "relative") !== DEFAULT_SETTINGS.timestampFormat
                  ? () => this.resetSettingKey("timestampFormat")
                  : null,
            }
          )
        ),
    });

    // Advanced cards fold to a summary of what they hold; they start open when something differs
    // from the default, so a customised value is never out of sight.
    const foldOf = (items: Array<[string, string]>) => {
      const cur = s as Record<string, any>;
      const def = DEFAULT_SETTINGS as Record<string, any>;
      const list = items.map(([titleKey, key]) => ({
        title: t(titleKey),
        changed: (cur[key] ?? def[key]) !== def[key],
      }));
      return { summary: disclosureSummary(list), initial: list.some((it) => it.changed) };
    };
    const visualCard = this.section(c, {
      id: "set-card-visual-density",
      icon: "eye",
      tone: "violet",
      title: t("settings.cardVisualDensityTitle"),
      hint: t("settings.cardVisualDensitySub"),
      collapse: foldOf([
        ["settings.attnTitle", "uxGroupAttention"],
        ["settings.hlTitle", "uxHighlightNeedsYou"],
        ["settings.selTitle", "uxSelectionStyle"],
        ["settings.cmpTitle", "uxCompactRows"],
        ["settings.cmpShelfTitle", "uxCompactShelfRows"],
        ["settings.quietTitle", "uxQuietChrome"],
      ]),
      bodyEl: () =>
        v_flex()
          .w_full()
          .gap(0)
          .child(
            this.row(
              c,
              "set-ux-attn",
              t("settings.attnTitle"),
              t("settings.attnDesc"),
              rowSwitch(
                c,
                "set-ux-attn",
                Boolean(s.uxGroupAttention),
                () => this.updateSettings({ uxGroupAttention: !s.uxGroupAttention }),
                { label: t("settings.attnTitle") }
              ),
              {
                highlightNeeds: hl,
                resetAction:
                  Boolean(s.uxGroupAttention) !== DEFAULT_SETTINGS.uxGroupAttention
                    ? () => this.resetSettingKey("uxGroupAttention")
                    : null,
              }
            )
          )
          .child(
            this.row(
              c,
              "set-ux-hl",
              t("settings.hlTitle"),
              t("settings.hlDesc"),
              rowSwitch(
                c,
                "set-ux-hl",
                Boolean(s.uxHighlightNeedsYou),
                () => this.updateSettings({ uxHighlightNeedsYou: !s.uxHighlightNeedsYou }),
                { label: t("settings.hlTitle") }
              ),
              {
                highlightNeeds: hl,
                resetAction:
                  Boolean(s.uxHighlightNeedsYou) !== DEFAULT_SETTINGS.uxHighlightNeedsYou
                    ? () => this.resetSettingKey("uxHighlightNeedsYou")
                    : null,
              }
            )
          )
          .child(
            this.row(
              c,
              "set-ux-sel",
              t("settings.selTitle"),
              t("settings.selDesc"),
              zedSeg(
                c,
                "uxsel",
                [
                  { value: "rail", label: t("settings.selRail") },
                  { value: "surface", label: t("settings.selSurface") },
                  { value: "ring", label: t("settings.selRing") },
                ],
                s.uxSelectionStyle || "surface",
                (v) => this.updateSettings({ uxSelectionStyle: v })
              ),
              {
                highlightNeeds: hl,
                resetAction:
                  (s.uxSelectionStyle || "surface") !== DEFAULT_SETTINGS.uxSelectionStyle
                    ? () => this.resetSettingKey("uxSelectionStyle")
                    : null,
              }
            )
          )
          .children(
            (
              [
                ["set-ux-cmp", "uxCompactRows", "settings.cmpTitle", "settings.cmpDesc"],
                ["set-ux-cmp-shelf", "uxCompactShelfRows", "settings.cmpShelfTitle", "settings.cmpShelfDesc"],
              ] as const
            ).map(([id, key, title, description]) => {
              const enabled = Boolean(s[key]);
              const modified = enabled !== DEFAULT_SETTINGS[key];
              const label = t(title);
              return this.row(
                c,
                id,
                label,
                t(description),
                rowSwitch(c, id, enabled, () => this.updateSettings({ [key]: !enabled }), { label }),
                { highlightNeeds: hl, resetAction: modified ? () => this.resetSettingKey(key) : null }
              );
            })
          )
          .child(
            this.row(
              c,
              "set-ux-quiet",
              t("settings.quietTitle"),
              t("settings.quietDesc"),
              rowSwitch(
                c,
                "set-ux-quiet",
                Boolean(s.uxQuietChrome),
                () => this.updateSettings({ uxQuietChrome: !s.uxQuietChrome }),
                { label: t("settings.quietTitle") }
              ),
              {
                highlightNeeds: hl,
                resetAction:
                  Boolean(s.uxQuietChrome) !== DEFAULT_SETTINGS.uxQuietChrome
                    ? () => this.resetSettingKey("uxQuietChrome")
                    : null,
              }
            )
          ),
    });

    const safetyCard = this.section(c, {
      id: "set-card-terminal-safety",
      icon: "alert-triangle",
      tone: "blocked",
      title: t("settings.cardTerminalSafetyTitle"),
      hint: t("settings.cardTerminalSafetySub"),
      collapse: foldOf([
        ["settings.fileLinksTitle", "openFileLinksInPanel"],
        ["settings.cunpinTitle", "confirmThreadUnpin"],
        ["settings.carchTitle", "confirmThreadArchive"],
        ["settings.cdelTitle", "confirmThreadDelete"],
      ]),
      bodyEl: () =>
        v_flex()
          .w_full()
          .gap(0)
          .child(
            this.row(
              c,
              "set-filelinks",
              t("settings.fileLinksTitle"),
              t("settings.fileLinksDesc", { mod: isMacPlatform() ? "Cmd" : "Ctrl" }),
              rowSwitch(
                c,
                "set-filelinks",
                s.openFileLinksInPanel !== false,
                () => this.updateSettings({ openFileLinksInPanel: !(s.openFileLinksInPanel !== false) }),
                { label: t("settings.fileLinksTitle") }
              ),
              {
                highlightNeeds: hl,
                resetAction:
                  (s.openFileLinksInPanel !== false) !== DEFAULT_SETTINGS.openFileLinksInPanel
                    ? () => this.resetSettingKey("openFileLinksInPanel")
                    : null,
              }
            )
          )
          .child(this.cardSubhead(c, { label: t("settings.subheadConfirmActions"), bg: c.chrome }))
          .child(
            this.row(
              c,
              "set-cunpin",
              t("settings.cunpinTitle"),
              t("settings.cunpinDesc"),
              rowSwitch(
                c,
                "set-cunpin",
                Boolean(s.confirmThreadUnpin),
                () => this.updateSettings({ confirmThreadUnpin: !s.confirmThreadUnpin }),
                { label: t("settings.cunpinTitle") }
              ),
              {
                highlightNeeds: hl,
                resetAction:
                  Boolean(s.confirmThreadUnpin) !== DEFAULT_SETTINGS.confirmThreadUnpin
                    ? () => this.resetSettingKey("confirmThreadUnpin")
                    : null,
              }
            )
          )
          .child(
            this.row(
              c,
              "set-carch",
              t("settings.carchTitle"),
              t("settings.carchDesc"),
              rowSwitch(
                c,
                "set-carch",
                Boolean(s.confirmThreadArchive),
                () => this.updateSettings({ confirmThreadArchive: !s.confirmThreadArchive }),
                { label: t("settings.carchTitle") }
              ),
              {
                highlightNeeds: hl,
                resetAction:
                  Boolean(s.confirmThreadArchive) !== DEFAULT_SETTINGS.confirmThreadArchive
                    ? () => this.resetSettingKey("confirmThreadArchive")
                    : null,
              }
            )
          )
          .child(
            this.row(
              c,
              "set-cdel",
              t("settings.cdelTitle"),
              t("settings.cdelDesc"),
              rowSwitch(
                c,
                "set-cdel",
                s.confirmThreadDelete !== false,
                () => this.updateSettings({ confirmThreadDelete: !(s.confirmThreadDelete !== false) }),
                { label: t("settings.cdelTitle") }
              ),
              {
                highlightNeeds: hl,
                resetAction:
                  (s.confirmThreadDelete !== false) !== DEFAULT_SETTINGS.confirmThreadDelete
                    ? () => this.resetSettingKey("confirmThreadDelete")
                    : null,
              }
            )
          )
          .child(
            this.row(
              c,
              "set-reset-remembered",
              t("settings.resetRemembered"),
              t("settings.localPrefsDesc"),
              zedBtn(c, {
                id: "set-reset-remembered-btn",
                label: t("settings.resetRememberedBtn"),
                icon: "rotate-ccw",
                flush: true,
                onClick: (_e, c2) => {
                  this.history.prefs(resetRememberedLocalPrefs, { title: "settings.resetRemembered" });
                  c2?.notify?.();
                },
              }),
              {}
            )
          ),
    });

    // Everyday choices first, the folded advanced cards last.
    return [
      ["set-card-sidebar-mode", sidebarModeCard],
      ["set-card-appearance", appearanceCard],
      ["set-card-sidebar-org", sidebarOrgCard],
      ["set-card-visual-density", visualCard],
      ["set-card-terminal-safety", safetyCard],
    ];
  }

  /** Values the lifecycle tab reads for the active scope (snooze times come from the fleet unless a machine is targeted). */
  lcScopeVals(ms: Record<string, any>): LcVals {
    const fleet = this._rc?.fleet || getFleetSettings();
    const presets = (this._targetScope ? ms.snoozePresets : fleet.snoozePresets) || [];
    return lcVals(ms, presets.length);
  }

  /** Lifecycle preset cards: three presets plus ‘사용자 지정’, each with its three value pills. */
  renderLcPresets(c: ThemePalette, ms: Record<string, any>): Element {
    const active = this.getActivePolicyPreset(ms);
    const cur = this.lcScopeVals(ms);
    // One value line per card. Match the graph's icons and keep full descriptions on hover.
    const pillRow = (id: string, values: LcVals) =>
      h_flex()
        .w_full()
        .h(18)
        .overflow_hidden()
        .items_center()
        .gap(4)
        .children(
          lcPresetPills(values).map((p, index) =>
            zedPill(c, {
              id: `set-preset-${id}-${index}`,
              label: p.label,
              icon: p.icon,
              tooltip: p.tooltip,
              tone: p.on ? "accent" : "neutral",
              size: "xs",
            })
          )
        );
    const tile = (titleKey: string, on: boolean, trailing: Element | null, line: Element) =>
      v_flex()
        .flex_1()
        .min_w(0)
        .px(UI.inset)
        .py(8)
        .gap(6)
        .child(
          h_flex()
            .w_full()
            .h(18)
            .items_center()
            .justify_between()
            .gap(6)
            .child(
              flexTruncateText(t(titleKey), {
                size: UI.fsControl,
                weight: on ? "semibold" : "medium",
                color: on ? c.accentText : c.fg,
              })
            )
            .when(Boolean(trailing), (el) => el.child(trailing!))
        )
        .child(line);
    const check = () => svg(I("check")).size(UI.iconSm).flex_none().text_color(c.accentText);
    const cards = POLICY_PRESETS.map((p) => {
      const on = active === p.id;
      const pv = lcVals(lcWithPatch(ms, p.patch), cur.snoozeCount);
      return zedTile(c, tile(p.titleKey, on, on ? check() : null, pillRow(p.id, pv)), {
        id: `set-preset-policy-${p.id}`,
        on,
        label: t(p.titleKey),
        onHover: (hov, c2) => {
          const next = hov && !on ? p.id : this._lcPeek === p.id ? null : this._lcPeek;
          if (next !== this._lcPeek) {
            this._lcPeek = next;
            c2?.notify?.();
          }
        },
        onClick: (_e, c2) => this.applyLcPreset(p.id, ms, c2),
      });
    });
    const custom = active === null;
    const revert = custom
      ? zedBtn(c, {
          id: "set-preset-policy-revert",
          label: t("settings.lcRevert"),
          icon: "rotate-ccw",
          size: "xs",
          variant: "ghost",
          onClick: (_e, c2) => this.applyLcPreset(this.lcNearestPreset(ms), ms, c2),
        })
      : null;
    const customLine = custom
      ? pillRow("custom", cur)
      : div()
          .h(18)
          .w_full()
          .flex()
          .items_center()
          .child(flexTruncateText(t("settings.lcCustomHint"), { size: UI.fsMeta, color: c.dim }));
    const customCard = zedTile(c, tile("settings.lcCustom", custom, revert, customLine), {
      id: "set-preset-policy-custom",
      on: custom,
      label: t("settings.lcCustom"),
      enabled: false,
      cursorPointer: false,
    });
    // Allow for three icons, padding and up to ten em of values per card.
    // Only the column count changes with the window or font, never the button height.
    const narrow = (settingsDialogW() - 2) / 4 < 106 + 10 * UI.fsMeta;
    const pair = (first: Element, second: Element) => {
      const row = h_flex().children(joined(c.ruleOnPopover, [first, second]));
      return narrow ? row.w_full() : row.flex_1().min_w(0);
    };
    const rest = pair(cards[2], customCard).border_color(c.ruleOnPopover);
    return (narrow ? v_flex() : h_flex())
      .w_full()
      .child(pair(cards[0], cards[1]))
      .child(narrow ? rest.border_t(1) : rest.border_l(1));
  }

  /** The preset whose values are closest to `ms` (what ‘되돌리기’ goes back to). */
  lcNearestPreset(ms: Record<string, any>): string {
    let best: { id: string; n: number } | null = null;
    for (const p of POLICY_PRESETS) {
      const n = lcPatchDiff(ms, p.patch).length;
      if (!best || n < best.n) best = { id: p.id, n };
    }
    return best!.id;
  }

  applyLcPreset(id: string, ms: Record<string, any>, cx: Context | null): void {
    const preset = POLICY_PRESETS.find((p) => p.id === id);
    if (!preset) return;
    if (lcPatchDiff(ms, preset.patch).length === 0) return;
    this._lcPeek = null;
    this.updateScopeSettings(this._targetScope, preset.patch, undefined, { title: preset.titleKey, preset: true });
    cx?.notify?.();
  }

  showToast(direction: "edit" | "undo" | "redo", entry: HistoryEntry): void {
    const toast = { direction, entry };
    this._toast = toast;
    this.kickEnter("toast");
    this._scope?.spawn(async (c3, isClosed) => {
      await c3?.sleep?.(7000);
      if (isClosed() || this._toast !== toast) return;
      this._toast = null;
      c3.notify();
    });
  }

  /**
   * Puts a direct child of a scroll area at its top edge. scroll_to_item only scrolls as far as needed, so
   * going to the last child first makes the second scroll come from below.
   */
  scrollToTop(handle: ScrollHandle | null | undefined, idx: number, last: number): void {
    if (!handle) return;
    handle.scroll_to_item?.(last);
    const turn = ++this._scrollTurn;
    this._scope?.spawn(async (c3, isClosed) => {
      await c3?.sleep?.(32);
      if (isClosed() || turn !== this._scrollTurn) return;
      handle.scroll_to_item?.(idx);
      c3.notify();
    });
  }

  /**
   * Undo a preset from its toast. After later edits, here or on another device, it restores only the values
   * that still hold what the preset wrote. The cleanup rule and its action work together: once either was
   * edited both stay, or an old condition would come back under the user's new rule.
   */
  undoLcPreset(entry: HistoryEntry, cx: Context | null): void {
    const { change } = entry;
    if (change.kind !== "scope" || !("patch" in change.edit)) return;
    const applied = change.edit.patch;
    const now = getScopeSettings(change.scope) as Record<string, any>;
    const edited = lcPatchDiff(now, applied);
    if (edited.length === 0 && this.history.undoEntry === entry) {
      this.stepHistory("undo", cx);
      return;
    }
    const cleanupEdited = edited.some(
      (key) => key.startsWith("worktreeCleanup.") || key === "settledThreadCleanupAction"
    );
    this.history.undoPart(entry, (key) =>
      key === "worktreeCleanup" || key === "settledThreadCleanupAction" ? !cleanupEdited : !edited.includes(key)
    );
  }

  toneColors(c: ThemePalette, tone: ToneKind): { bg: Color; fg: Color } {
    if (tone === "indigo") return { bg: c.indigoSurface, fg: c.indigo };
    if (tone === "cyan") return { bg: c.sleepingSurface, fg: c.sleeping };
    if (tone === "amber") return { bg: c.workingSurface, fg: c.working };
    if (tone === "emerald") return { bg: c.doneSurface, fg: c.done };
    if (tone === "violet") return { bg: c.violetSurface, fg: c.violet };
    if (tone === "blocked") return { bg: c.blockedSurface, fg: c.blocked };
    return { bg: c.accentSurface, fg: c.accentText };
  }

  sectionIcon(c: ThemePalette, icon: string, tone: ToneKind): Element {
    const tc = this.toneColors(c, tone);
    return div()
      .w(24)
      .h(24)
      .flex_none()
      .rounded(0)
      .bg(tc.bg)
      .flex()
      .items_center()
      .justify_center()
      .child(svg(I(icon)).size(UI.icon).text_color(tc.fg));
  }

  /** One graph line as a native path: on = solid accent, off = dashed, manual = dotted. */
  lcPathEl(line: LcLine, c: ThemePalette, sel: boolean, hot: boolean): Element[] {
    const pb = PathBuilder as any;
    const win = (globalThis as any).window;
    if (typeof pb?.stroke !== "function" || typeof win?.paint_path !== "function") return [];
    const color: Color = sel || line.kind === "on" ? c.accentText : c.dim;
    const width = sel || hot ? 2.5 : 1.5;
    let b = pb.stroke(width);
    // Selection recolors and thickens the line but keeps its dash, so an off rule still reads as off.
    if (line.kind === "off") b = b.dash_array([5, 4]);
    else if (line.kind === "manual") b = b.dash_array([1.5, 3]);
    b = b.move_to(line.pts[0][0], line.pts[0][1]);
    for (const [x, y] of line.pts.slice(1)) b = b.line_to(x, y);
    const out: Element[] = [win.paint_path(b.build(), color)];
    if (line.arrow) {
      const [x1, y1] = line.pts[line.pts.length - 2];
      const [x2, y2] = line.pts[line.pts.length - 1];
      const len = Math.hypot(x2 - x1, y2 - y1) || 1;
      const dx = (x2 - x1) / len;
      const dy = (y2 - y1) / len;
      const tip: [number, number] = [x2 + dx * 0.5, y2 + dy * 0.5];
      const bx = x2 - dx * 7.5;
      const by = y2 - dy * 7.5;
      const head = pb
        .fill()
        .add_polygon([tip, [bx - dy * 4, by + dx * 4], [bx + dy * 4, by - dx * 4]], true)
        .build();
      out.push(win.paint_path(head, color));
    }
    return out;
  }

  /** Text widths the graph layout needs: probe measurements, estimated until the first layout. */
  lcMeasure(): LcMeasure {
    const est = (str: string, fs: number) =>
      [...str].reduce((w, ch) => w + (ch.charCodeAt(0) >= 0x2e80 ? fs : fs * 0.6), 0);
    const colEst = (col: 0 | 1 | 2) =>
      Math.max(
        ...(Object.keys(LC_NODE_META) as LcNodeId[])
          .filter((k) => LC_COLUMN_OF[k] === col)
          .flatMap((k) => {
            const m = LC_NODE_META[k];
            return [est(t(m.key), UI.fsControl), m.sub ? est(t(m.sub), UI.fsMeta) : 0];
          })
      );
    const chipEst = (id: "sleep" | "cleanup" | "settle") =>
      Math.max(...lcWidestChip(id).map(([n, v]) => est(`${n} ${v}`, UI.fsSub) + 33));
    const tw = this._lcTW;
    return {
      col: [tw.col0 ?? colEst(0), tw.col1 ?? colEst(1), tw.col2 ?? colEst(2)],
      sleep: tw.sleep ?? chipEst("sleep"),
      cleanup: tw.cleanup ?? chipEst("cleanup"),
      settle: tw.settle ?? chipEst("settle"),
    };
  }

  /** One chip's body: rule name, value and a pencil (▾ on the cleanup chip, whose target is a choice). */
  lcChipBody(
    c: ThemePalette,
    id: LcEdgeId,
    name: string,
    value: string,
    look: { bg: Color; fg: Color; sel: boolean },
    maxW: number | null
  ): Element {
    let el = h_flex()
      .h(22)
      .px(7)
      .gap(4)
      .rounded(2)
      .items_center()
      .flex_none()
      .bg(look.bg)
      .text_color(look.fg)
      .text_size(UI.fsSub)
      .whitespace_nowrap();
    if (maxW != null) el = el.max_w(maxW).overflow_hidden();
    return (
      el
        .child(
          div()
            .flex_none()
            .font_weight(400)
            .opacity(look.sel ? 0.85 : 0.78)
            .child(name)
        )
        // Only a capped chip may shrink its value; the probe (no cap) must report the full text width, or
        // the layout reserves too little room and the real chip is cut off.
        .child(
          maxW != null
            ? div()
                .min_w(0)
                .overflow_hidden()
                .text_ellipsis()
                .font_weight(look.sel ? 600 : 500)
                .child(value)
            : div()
                .flex_none()
                .font_weight(look.sel ? 600 : 500)
                .child(value)
        )
        .child(
          svg(I(id === "cleanup" ? "chevron-down" : "pencil"))
            .size(UI.iconXs)
            .flex_none()
            .opacity(look.sel ? 1 : 0.6)
            .text_color(look.fg)
        )
    );
  }

  /**
   * Hidden probes: the longest node text per column and the widest sleep/cleanup chip, measured with
   * the real fonts so the layout can size itself once per locale and font size.
   */
  lcProbes(c: ThemePalette): Element {
    const store = this._lcTW;
    const probe = (key: string, el: Element) =>
      el.on_size_change((sz, cx) => {
        if (this._closed || !sz) return;
        const w = sz.width / hostZoom();
        if (!(w > 0) || Math.abs(w - (store[key] ?? -1)) < 0.5) return;
        store[key] = w;
        cx?.notify?.();
      });
    const col = (n: 0 | 1 | 2) =>
      probe(
        `col${n}`,
        v_flex()
          .flex_none()
          .items_start()
          .children(
            (Object.keys(LC_NODE_META) as LcNodeId[])
              .filter((k) => LC_COLUMN_OF[k] === n)
              .flatMap((k) => {
                const m = LC_NODE_META[k];
                const out = [div().text_size(UI.fsControl).font_medium().whitespace_nowrap().child(t(m.key))];
                if (m.sub) out.push(div().text_size(UI.fsMeta).whitespace_nowrap().child(t(m.sub)));
                return out;
              })
          )
      );
    // Bold, as a chosen chip is: the widest it gets.
    const look = { bg: c.raised, fg: c.muted, sel: true };
    const chips = (id: "sleep" | "cleanup" | "settle") =>
      probe(
        id,
        v_flex()
          .flex_none()
          .items_start()
          .children(lcWidestChip(id).map(([n, v]) => this.lcChipBody(c, id, n, v, look, null)))
      );
    return div()
      .id("set-lc-probes")
      .absolute()
      .left(0)
      .top(0)
      .opacity(0)
      .flex()
      .flex_col()
      .items_start()
      .children([col(0), col(1), col(2), chips("sleep"), chips("cleanup"), chips("settle")]);
  }

  /** The graph: column frames, lines, nodes, notes and value chips. */
  renderLcGraph(c: ThemePalette, v: LcVals, peekVals: LcVals | null, g: LcGeom): Element {
    const shown = peekVals || v;
    const lines = lcLines(g, shown);
    const target = lcTarget(shown);
    const rulesOn = lcCleanupOn(shown);
    const layer = () => div().absolute().top(0).left(0).w(g.W).h(LC_H);
    const centered = (x: number, y: number, h: number, w: number, child: Element) =>
      div()
        .absolute()
        .left(x - w / 2)
        .top(y - h / 2)
        .w(w)
        .h(h)
        .flex()
        .items_center()
        .justify_center()
        .child(child);
    const pick = (id: LcEdgeId, c2: Context | null) => this.pickLcEdge(id, c2);
    const hover = (id: LcEdgeId) => (hov: boolean, c2: Context) => {
      const next = hov ? id : this._lcHot === id ? null : this._lcHot;
      if (next !== this._lcHot) {
        this._lcHot = next;
        c2?.notify?.();
      }
    };

    const root = div().id("set-lc-graph").relative().w(g.W).h(LC_H).flex_none();
    root.child(this.lcProbes(c));
    for (const grp of g.groups) {
      root.child(div().absolute().left(grp.x).top(LC_GROUP_TOP).w(grp.w).h(LC_GROUP_H).bg(c.popover));
      root.child(
        div()
          .absolute()
          .left(grp.x)
          .top(0)
          .text_size(UI.fsMeta)
          .font_medium()
          .text_color(c.muted)
          .whitespace_nowrap()
          .child(t(grp.key))
      );
    }
    const paths = layer();
    lines.forEach((line) => {
      const sel = Boolean(line.id && this._lcSel === line.id);
      const hot = Boolean(line.id && this._lcHot === line.id);
      paths.children(this.lcPathEl(line, c, sel, hot));
    });
    root.child(paths);
    root.child(
      div()
        .absolute()
        .left(g.junction[0] - 3)
        .top(g.junction[1] - 3)
        .w(6)
        .h(6)
        .rounded_full()
        .bg(rulesOn ? c.accentText : c.dim)
    );
    // Wide invisible strips over each segment: a line is clickable along its length, like its chip.
    lines.forEach((line, li) => {
      if (!line.id) return;
      const id = line.id;
      for (let si = 0; si < line.pts.length - 1; si++) {
        const [x1, y1] = line.pts[si];
        const [x2, y2] = line.pts[si + 1];
        const left = Math.min(x1, x2) - 7;
        const top = Math.min(y1, y2) - 7;
        root.child(
          zedInteractive(
            div()
              .absolute()
              .left(left)
              .top(top)
              .w(Math.abs(x2 - x1) + 14)
              .h(Math.abs(y2 - y1) + 14),
            {
              id: `set-lc-hit-${id}-${li}-${si}`,
              role: "button",
              // The chip is the same control for the keyboard.
              tabStop: false,
              label: lcChipLabel(id, v, true).join(" "),
              onHover: hover(id),
              onClick: (_e, c2) => pick(id, c2),
            }
          )
        );
      }
    });
    for (const key of Object.keys(LC_NODE_META) as LcNodeId[]) {
      const n = g.nodes[key];
      const meta = LC_NODE_META[key];
      const tgt = rulesOn && target === key;
      const showSub = Boolean(meta.sub) && (key !== "wt" || target === "wt");
      root.child(
        h_flex()
          .id(`set-lc-node-${key}`)
          .absolute()
          .left(n.x - n.w / 2)
          .top(n.y - LC_NODE_H / 2)
          .w(n.w)
          .h(LC_NODE_H)
          .px(LC_NODE_INSET)
          .items_center()
          .justify_center()
          .bg(tgt ? c.accentSurface : c.popover)
          .border_1()
          .border_color(c.ruleOnPopover)
          .child(
            div()
              .absolute()
              .left(12)
              .top((LC_NODE_H - 2 - 24) / 2)
              .child(this.sectionIcon(c, meta.icon, meta.tone))
          )
          .child(
            v_flex()
              .min_w(0)
              .items_center()
              .child(
                div().text_size(UI.fsControl).font_medium().text_color(c.fg).whitespace_nowrap().child(t(meta.key))
              )
              .when(showSub, (el) =>
                el.child(div().text_size(UI.fsMeta).text_color(c.dim).whitespace_nowrap().child(t(meta.sub!)))
              )
          )
      );
    }
    root.child(
      centered(
        g.note[0],
        g.note[1],
        16,
        200,
        div().text_size(UI.fsMeta).text_color(c.dim).whitespace_nowrap().child(t("settings.lcNoteManualSettle"))
      )
    );
    for (const ch of g.chips) {
      const id = ch.id;
      const [name, value] = lcChipLabel(id, shown);
      const fullValue = lcChipLabel(id, shown, true)[1];
      const kind = lcEdgeKind(id, shown);
      const sel = this._lcSel === id;
      const hot = this._lcHot === id && !sel;
      const peek =
        Boolean(peekVals) && lcChipLabel(id, v, true).join("|") + lcEdgeKind(id, v) !== `${name}|${fullValue}${kind}`;
      const bg = sel || peek ? c.selected : hot ? c.hover : kind === "on" ? c.accentSurface : c.raised;
      const fg = sel || peek || hot ? c.fg : kind === "on" ? c.accentText : c.muted;
      const [from, to] = lcEdgeEnds(id, shown);
      const chip = zedInteractive(this.lcChipBody(c, id, name, value, { bg, fg, sel }, ch.maxW), {
        id: `set-lc-chip-${id}`,
        role: "button",
        label: t("settings.lcChipTip", { from, to, name, value: fullValue }),
        selected: sel,
        onHover: hover(id),
        onClick: (_e, c2) => pick(id, c2),
      });
      // A slot past the graph's edge would count as content to scroll to.
      root.child(centered(ch.x, ch.y, 22, 2 * Math.min(180, ch.x, g.W - ch.x), chip));
    }
    return root;
  }

  /** Select (or clear) an edge: its settings open below and, if the tab scrolls as a page, come into view. */
  pickLcEdge(id: LcEdgeId, c2: Context | null): void {
    this._lcHot = null;
    if (this._lcSel === id) this._lcSel = null;
    else this.openLcEdge(id);
    c2?.notify?.();
  }

  openLcEdge(id: LcEdgeId): void {
    this._lcSel = id;
    this._lcHot = null;
    this.lcDetailScroll?.scroll_to_item?.(0);
    this.kickEnter("lcPane");
    // The page's children: top, separator, pane, end.
    if (this.lcFlowMode()) this.scrollToTop(this.tabScrolls.automation, 2, 3);
  }

  /** Legend under the graph, with the preset-preview hint on the right. */
  renderLcLegend(c: ThemePalette, peekHint: string, width: number): Element {
    const pb = PathBuilder as any;
    const win = (globalThis as any).window;
    const sample = (kind: LcKind) => {
      const color: Color = kind === "on" ? c.accentText : c.dim;
      const box = div().w(16).h(8).flex_none().relative();
      if (typeof pb?.stroke !== "function" || typeof win?.paint_path !== "function") return box;
      let b = pb.stroke(1.5);
      if (kind === "off") b = b.dash_array([5, 4]);
      else if (kind === "manual") b = b.dash_array([1.5, 3]);
      return box.child(win.paint_path(b.move_to(0, 4).line_to(16, 4).build(), color));
    };
    const item = (kind: LcKind, key: string, first: boolean) =>
      h_flex()
        .gap(4)
        .items_center()
        .when(!first, (el) => el.ml(8))
        .child(sample(kind))
        .child(div().text_size(UI.fsMeta).text_color(c.dim).whitespace_nowrap().child(t(key)));
    return h_flex()
      .id("set-lc-legend")
      .w(width)
      .min_h(18)
      .mt(6)
      .items_center()
      .justify_between()
      .gap(16)
      .child(
        h_flex()
          .items_center()
          .child(item("on", "settings.lcLegendAuto", true))
          .child(item("off", "settings.lcLegendOff", false))
          .child(item("manual", "settings.lcLegendManual", false))
      )
      .child(div().text_size(UI.fsMeta).text_color(c.dim).whitespace_nowrap().child(peekHint));
  }

  /** Presets, graph heading, graph and legend: the part of the tab that stays put. */
  renderLcTop(c: ThemePalette, ms: Record<string, any>): Element {
    const v = this.lcScopeVals(ms);
    const peek = this._lcPeek ? POLICY_PRESETS.find((p) => p.id === this._lcPeek) : null;
    const peekVals = peek ? lcVals(lcWithPatch(ms, peek.patch), v.snoozeCount) : null;
    const g = lcGeom(this.lcMeasure());
    let peekHint = t("settings.lcPeekHint");
    if (peek && peekVals) {
      const n = g.chips.filter(
        (ch) =>
          lcChipLabel(ch.id, v, true).join("|") + lcEdgeKind(ch.id, v) !==
          lcChipLabel(ch.id, peekVals, true).join("|") + lcEdgeKind(ch.id, peekVals)
      ).length;
      const name = t(peek.titleKey);
      peekHint = n > 0 ? t("settings.lcPeekChanges", { name, n }) : t("settings.lcPeekSame", { name });
    }
    // A graph wider than the page (long locale strings, narrow window) keeps its size and layout and
    // scrolls sideways inside its own frame. The legend and the hint stay in view.
    const room = settingsDialogW() - 2 - 2 * UI.inset;
    const graph = this.renderLcGraph(c, v, peekVals, g);
    const stage =
      g.W > room
        ? div()
            .relative()
            .w_full()
            .pb(8)
            .child(
              zedScrollRegion(
                div().w_full().flex().overflow_x_scroll().child(graph),
                "set-lc-graph-scroll",
                this.lcGraphScroll,
                { trackScroll: true }
              )
            )
            .child(zedScrollThumb("set-lc-graph-scroll", "horizontal"))
        : graph;
    return v_flex()
      .w_full()
      .flex_none()
      .child(this.renderLcPresets(c, ms))
      .child(this.renderLcGraphHead(c, t("settings.lcGraphHint")))
      .child(
        v_flex()
          .w_full()
          .px(UI.inset)
          .items_center()
          .pb(8)
          .child(stage)
          .child(this.renderLcLegend(c, peekHint, Math.min(g.W, room)))
      );
  }

  /** The heading of the graph, with the machine the tab applies to. */
  renderLcGraphHead(c: ThemePalette, hint: string): Element {
    return div()
      .w_full()
      .border_t(1)
      .border_color(c.borderSubtle)
      .child(this.sectionHead(c, t("settings.lcGraphTitle"), hint, this.renderTabScope(c)));
  }

  /** A title on the page with its hint (one line height for both, so their text shares a baseline) and flush controls. */
  sectionHead(c: ThemePalette, title: string, hint: string, trailing: Element | null): Element {
    return h_flex()
      .w_full()
      .h(SECTION_BAR_H)
      .pl(UI.inset)
      .gap(10)
      .items_stretch()
      .line_height(`${UI.fsTitle + 5}px`)
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .gap(10)
          .items_center()
          .child(
            div().flex_none().text_size(UI.fsTitle).font_semibold().text_color(c.fg).whitespace_nowrap().child(title)
          )
          .child(flexTruncateText(hint, { size: UI.fsSub, color: c.dim }))
      )
      .when(Boolean(trailing), (el) => el.child(trailing!));
  }

  /** 92% of the window inside its 24px margins, at most SETTINGS_DIALOG_MAX_H: one height on every tab. */
  settingsDialogH(): number {
    const vh = Number(settingsViewport()?.height) / hostZoom();
    return vh > 0 ? Math.min(SETTINGS_DIALOG_MAX_H, Math.floor((vh - 48) * 0.92)) : SETTINGS_DIALOG_MAX_H;
  }

  /**
   * Whether the tab is too short to pin the presets and graph, so the whole body scrolls. Decided from
   * the fixed dialog height and the presets + graph block (banners excluded), so a machine banner
   * appearing never flips the layout.
   */
  lcFlowMode(): boolean {
    const top = measuredHeight(this._lcH, "top", -1);
    if (top < 0) return false;
    const body = this.settingsDialogH() - measuredHeight(this._chromeH, "chrome", SETTINGS_CHROME_FALLBACK_H);
    return body - 2 - top - 1 < LC_DETAIL_MIN;
  }

  /** Banners (machine scope, offline) open inside the body over 240 ms, push the content down and close over 150 ms. */
  bannerReveal(id: string, banners: Element[]): Element {
    const open = banners.length > 0;
    const measured = measuredHeight(this._revealH, id, -1);
    const inner = measureHeight(
      v_flex()
        .id(`${id}-inner`)
        .w_full()
        .flex_none()
        .gap(12)
        .pb(open ? 12 : 0)
        .children(banners),
      this._revealH,
      id,
      () => Boolean(this._closed)
    );
    const ms = open ? 240 : 150;
    const easing = open ? "ease-out" : "ease-in";
    return div()
      .id(id)
      .w_full()
      .flex_none()
      .overflow_hidden()
      .h(open ? Math.max(0, measured) : 0)
      .opacity(open ? 1 : 0)
      .transition("height", { duration: ms, easing })
      .transition("opacity", { duration: ms, easing })
      .child(inner);
  }

  /** Arm a one-shot enter transition (fade, and a short rise) for the element rendered under `key`. */
  kickEnter(key: string): void {
    this._enter[key] = true;
    this._scope?.spawn(async (c3, isClosed) => {
      await c3?.sleep?.(16);
      if (isClosed() || !this._enter[key]) return;
      this._enter[key] = false;
      c3.notify();
    });
  }

  /** A preset or setting value as the rows write it: ‘7일’, ‘끔’. */
  lcFormat(key: string, value: any): string {
    if (key === "settledThreadCleanupAction") {
      return value === "archive_thread"
        ? t("settings.wcActArch")
        : value === "worktree_only"
          ? t("settings.wcActWtOnly")
          : t("settings.wcActDel");
    }
    if (key === "worktreeCleanup.mode") return value === "custom" ? t("settings.lcOn") : t("settings.lcOff");
    if (key === "worktreeCleanup.worktreeKeepWhen") return t(LC_KEEP_SHORT[value] || "settings.lcKeepUncommShort");
    if (key === "unloadGraceSeconds") return t("settings.lcSecs", { n: value });
    if (key === "sidebarAutoSettleAfterDays" || key === "worktreeCleanup.worktreeSettledAfterDays")
      return value == null ? t("settings.lcDayOff") : t("time.daysCount", { n: value });
    if (typeof value === "boolean") return value ? t("settings.lcOn") : t("settings.lcOff");
    return String(value ?? "");
  }

  lcInfoRow(c: ThemePalette, text: string): Element {
    return h_flex()
      .w_full()
      .px(12)
      .py(6)
      .gap(8)
      .items_start()
      .relative()
      .child(topRule(c))
      .child(svg(I("info")).size(UI.iconSm).mt(2).flex_none().text_color(c.muted))
      .child(div().flex_1().min_w(0).text_size(UI.fsSub).text_color(c.muted).child(text));
  }

  lcLinkRow(
    c: ThemePalette,
    id: string,
    icon: string,
    text: string,
    onClick: (ev: ClickEvent, cx: Context) => void
  ): Element {
    return zedInteractive(
      h_flex()
        .w_full()
        .px(12)
        .py(6)
        .gap(8)
        .items_center()
        .relative()
        .child(topRule(c))
        .text_size(UI.fsSub)
        .text_color(c.muted)
        .hover((sh) => sh.bg(c.hover).text_color(c.fg))
        .child(svg(I(icon)).size(UI.iconSm).flex_none().text_color(c.muted))
        .child(div().flex_1().min_w(0).child(text))
        .child(svg(I("chevron-right")).size(UI.iconSm).flex_none().text_color(c.muted)),
      { id, role: "button", label: text, onClick }
    );
  }

  /** Protection before removal: three keep levels and ‘always remove’, which asks first. */
  renderLcProtect(c: ThemePalette, keepWhen: string, onPick: (val: string) => void, enabled: boolean): Element {
    const opt = (val: string, titleKey: string, descKey: string, danger: boolean) => {
      const on = keepWhen === val;
      const tone = !enabled ? c.disabled : danger ? c.blocked : c.accent;
      return zedInteractive(
        h_flex()
          .w_full()
          .px(UI.inset)
          .py(6)
          .gap(10)
          .items_start()
          .border_t(1)
          .border_color(c.popover)
          .bg(on && enabled ? (danger ? c.blockedSurface : c.selected) : c.raised)
          .hover((sh) => {
            if (!on && enabled) sh.bg(c.hover);
          })
          .child(
            div()
              .w(14)
              .h(14)
              .mt(2)
              .flex_none()
              .rounded_full()
              .border_1()
              .border_color(on ? tone : c.borderStrong)
              .flex()
              .items_center()
              .justify_center()
              .when(on, (el) => el.child(div().w(6).h(6).rounded_full().bg(tone)))
          )
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .gap(2)
              .child(
                div()
                  .text_size(UI.fsControl)
                  .text_color(!enabled ? c.disabled : danger ? c.blocked : c.fg)
                  .when(on, (el) => el.font_medium())
                  .child(t(titleKey))
              )
              .child(
                div()
                  .text_size(UI.fsSub)
                  .text_color(enabled ? c.dim : c.disabled)
                  .child(t(descKey))
              )
          ),
        {
          id: `set-wc-keep-${val}`,
          role: "segment",
          label: t(titleKey),
          checked: on,
          selected: on,
          enabled,
          onClick: (_e, c2) => {
            if (!on) onPick(val);
            c2?.notify?.();
          },
        }
      );
    };
    return v_flex()
      .id("set-wc-keep-list")
      .w_full()
      .child(opt("any-local-files", "settings.lcKeepAnyTitle", "settings.lcKeepAnyDesc", false))
      .child(opt("uncommitted-changes", "settings.lcKeepUncommTitle", "settings.lcKeepUncommDesc", false))
      .child(opt("tracked-changes", "settings.lcKeepTrackedTitle", "settings.lcKeepTrackedDesc", false))
      .child(opt("never", "settings.lcKeepNeverTitle", "settings.lcKeepNeverDesc", true));
  }

  /** Rows for one edge, in the order the preview shows them. */
  renderLcEdgeRows(
    c: ThemePalette,
    id: LcEdgeId,
    ms: Record<string, any>
  ): { rows: Element[]; footer: Element | null } {
    const fleet = this._rc?.fleet || getFleetSettings();
    const inMachineScope = Boolean(this._targetScope);
    const baseRef = inMachineScope ? fleet : DEFAULT_SETTINGS;
    const isScopedMod = (k: string): boolean =>
      inMachineScope ? hasScopeOverride(this._targetScope, k) || ms[k] !== baseRef[k] : ms[k] !== DEFAULT_SETTINGS[k];
    const showKey = (...keys: string[]): boolean =>
      !(this._targetScope && this.scopeOnlyOverrides) || keys.some((key) => hasScopeOverride(this._targetScope, key));
    const set = (patch: Record<string, any>, how?: Parameters<SettingsHistory["edit"]>[2]) => {
      this.updateScopeSettings(this._targetScope, patch, how);
    };
    const wc = ms.worktreeCleanup || DEFAULT_WORKTREE_CLEANUP;
    const baseWc = baseRef.worktreeCleanup || DEFAULT_WORKTREE_CLEANUP;
    const wcMod = (sub: string): boolean =>
      inMachineScope ? hasScopeOverride(this._targetScope, `worktreeCleanup.${sub}`) : wc[sub] !== baseWc[sub];
    const updateWc = (patch: Record<string, any>) => set({ worktreeCleanup: patch });
    // The switch and the conditions act at once while the rows that say what they lead to are shown.
    const outcomeShown = showKey("settledThreadCleanupAction") && showKey("worktreeCleanup.worktreeKeepWhen");
    const setCondition = (patch: Record<string, any>) => set({ worktreeCleanup: patch }, { direct: outcomeShown });
    const stepList = <T>(list: T[], cur: T, dir: number): T => {
      const i = list.indexOf(cur);
      const idx = i === -1 ? 0 : i;
      return list[Math.max(0, Math.min(list.length - 1, idx + dir))];
    };
    const days = (d: number | null, zeroNow = false) =>
      d == null ? t("settings.lcDayOff") : d === 0 && zeroNow ? t("settings.lcDayNow") : t("time.daysCount", { n: d });
    const sw = (rowId: string, title: string, on: boolean, toggle: () => void, enabled = true) =>
      rowSwitch(c, rowId, on, toggle, { label: title, disabled: !enabled });
    const stepperOff = { value: 0, min: 0, max: 0, enabled: false };
    const v = this.lcScopeVals(ms);
    // ‘사용자 지정’: a row whose value differs from the preset the values started from says so, and its
    // reset goes back to that preset's value rather than the app default.
    const base =
      this.getActivePolicyPreset(ms) === null ? POLICY_PRESETS.find((p) => p.id === this.lcNearestPreset(ms)) : null;
    const opts = (key: string, cur: any, extra: Record<string, any> = {}): Record<string, any> => {
      const wcKey = key.startsWith("worktreeCleanup.") ? key.slice(16) : null;
      const modified = wcKey ? wcMod(wcKey) : isScopedMod(key);
      const resetAction = modified ? () => this.resetScopeSettings(this._targetScope, key) : null;
      const pv = base ? lcPresetValue(base.patch as Record<string, any>, key) : undefined;
      if (base && pv !== undefined && (cur ?? null) !== pv) {
        const name = t(base.titleKey);
        const value = this.lcFormat(key, pv);
        return {
          scopeKey: key,
          ...extra,
          extraBadges: zedPill(c, { label: t("settings.lcInPreset", { name, value }), tone: "neutral", size: "xs" }),
          resetAction: () => (wcKey ? updateWc({ [wcKey]: pv }) : set({ [key]: pv })),
          resetTip: t("settings.lcRevertToPreset", { name, value }),
        };
      }
      return { scopeKey: key, ...extra, resetAction };
    };
    // Everything under the master switch shows its stored value and stops working while the switch is off.
    const wcOff = !v.wcOn;
    const wcOpts = (key: string, cur: any, extra: Record<string, any> = {}) =>
      opts(key, cur, { dimOff: wcOff, ...extra });
    const rows: Element[] = [];
    let footer: Element | null = null;
    const push = (key: string, el: () => Element) => {
      if (showKey(key)) rows.push(el());
    };
    if (id === "snztimes") {
      push("snoozePresets", () => this.renderLcSnoozeTimes(c, ms));
    } else if (id === "wake") {
      push("snoozeWakePolicy", () =>
        this.row(
          c,
          "set-snooze-wake-policy",
          t("settings.lcWakeTitle"),
          t("settings.lcWakeDesc"),
          zedSeg(
            c,
            "set-snooze-wake-policy",
            [
              { value: "never", label: t("settings.snoozeWakeNever") },
              { value: "on_escalation", label: t("settings.snoozeWakeOnEscalation") },
            ],
            v.wakeEarly ? "on_escalation" : "never",
            (val) => set({ snoozeWakePolicy: val })
          ),
          opts("snoozeWakePolicy", ms.snoozeWakePolicy)
        )
      );
    } else if (id === "settle") {
      const settleDayOpts: Array<number | null> = [null, 1, 3, 7, 14, 30];
      push("sidebarAutoSettleAfterDays", () =>
        this.row(
          c,
          "set-as-days",
          t("settings.lcSettleDaysTitle"),
          t("settings.lcSettleDaysDesc"),
          zedStepper(
            c,
            "set-as-days",
            days(v.settleDays),
            () => set({ sidebarAutoSettleAfterDays: stepList(settleDayOpts, v.settleDays, -1) }),
            () => set({ sidebarAutoSettleAfterDays: stepList(settleDayOpts, v.settleDays, 1) })
          ),
          opts("sidebarAutoSettleAfterDays", v.settleDays)
        )
      );
      push("sidebarAutoSettleOnMerge", () =>
        this.row(
          c,
          "set-as-merge",
          t("settings.lcSettlePrTitle"),
          t("settings.lcSettlePrDesc"),
          sw("set-as-merge", t("settings.lcSettlePrTitle"), v.settleOnMerge, () =>
            set({ sidebarAutoSettleOnMerge: !v.settleOnMerge })
          ),
          opts("sidebarAutoSettleOnMerge", v.settleOnMerge)
        )
      );
      push("sidebarAutoSettleKeepPullRequests", () =>
        this.row(
          c,
          "set-as-keeppr",
          t("settings.lcKeepPrTitle"),
          t("settings.lcKeepPrDesc"),
          sw(
            "set-as-keeppr",
            t("settings.lcKeepPrTitle"),
            v.keepPr,
            () => set({ sidebarAutoSettleKeepPullRequests: !v.keepPr }),
            v.settleDays != null
          ),
          opts("sidebarAutoSettleKeepPullRequests", v.keepPr, { dimOff: v.settleDays == null })
        )
      );
      if (showKey("childAwaitMode")) rows.push(this.cardSubhead(c, { label: t("settings.lcChildSub") }));
      push("childAwaitMode", () =>
        this.row(
          c,
          "set-child-await",
          t("settings.lcChildTitle"),
          v.childAuto ? t("settings.lcChildAutoDesc") : t("settings.lcChildManualDesc"),
          zedSeg(
            c,
            "set-child-await",
            [
              { value: "auto", label: t("settings.lcChildAuto") },
              { value: "manual", label: t("settings.lcChildManual") },
            ],
            v.childAuto ? "auto" : "manual",
            (val) => set({ childAwaitMode: val })
          ),
          opts("childAwaitMode", ms.childAwaitMode ?? "auto")
        )
      );
    } else if (id === "sleep") {
      push("unloadSettledWhenIdle", () =>
        this.row(
          c,
          "set-mem-unload",
          t("settings.lcSleepTitle"),
          t("settings.lcSleepDesc"),
          sw("set-mem-unload", t("settings.lcSleepTitle"), v.unloadSettled, () =>
            set({ unloadSettledWhenIdle: !v.unloadSettled })
          ),
          opts("unloadSettledWhenIdle", v.unloadSettled)
        )
      );
      const graceOff = !v.unloadSettled && !v.unloadSnoozed;
      const graceOpts = [3, 5, 10, 30, 60, 120, 300];
      // A stored value outside the list steps from the default (10s), like the old Automation tab.
      const stepGrace = (cur: number, dir: number): number => {
        const i = graceOpts.indexOf(cur);
        const idx = i === -1 ? graceOpts.indexOf(10) : i;
        return graceOpts[Math.max(0, Math.min(graceOpts.length - 1, idx + dir))];
      };
      push("unloadGraceSeconds", () =>
        this.row(
          c,
          "set-mem-grace",
          t("settings.lcGraceTitle"),
          t("settings.lcGraceDesc"),
          zedStepper(
            c,
            "set-mem-grace",
            t("settings.lcSecs", { n: v.grace }),
            () => set({ unloadGraceSeconds: stepGrace(v.grace, -1) }),
            () => set({ unloadGraceSeconds: stepGrace(v.grace, 1) }),
            undefined,
            graceOff ? stepperOff : undefined
          ),
          opts("unloadGraceSeconds", v.grace, { dimOff: graceOff })
        )
      );
    } else if (id === "snzsleep") {
      push("unloadSnoozedWhenIdle", () =>
        this.row(
          c,
          "set-mem-snz",
          t("settings.lcSnzSleepTitle"),
          t("settings.lcSnzSleepDesc"),
          sw("set-mem-snz", t("settings.lcSnzSleepTitle"), v.unloadSnoozed, () =>
            set({ unloadSnoozedWhenIdle: !v.unloadSnoozed })
          ),
          opts("unloadSnoozedWhenIdle", v.unloadSnoozed)
        )
      );
    } else if (id === "resume") {
      rows.push(this.lcInfoRow(c, t("settings.lcResumeInfo")));
      push("autoResumeOnUnsettle", () =>
        this.row(
          c,
          "set-mem-res",
          t("settings.lcResumeTitle"),
          t("settings.lcResumeDesc"),
          sw("set-mem-res", t("settings.lcResumeTitle"), v.autoResume, () =>
            set({ autoResumeOnUnsettle: !v.autoResume })
          ),
          opts("autoResumeOnUnsettle", v.autoResume)
        )
      );
    } else if (id === "cleanup") {
      const settledDayOpts: Array<number | null> = [null, 0, 1, 3, 7, 14, 30];
      push("worktreeCleanup.mode", () =>
        this.row(
          c,
          "set-wcmode",
          t("settings.lcCleanupTitle"),
          t("settings.lcCleanupDesc"),
          sw("set-wcmode", t("settings.lcCleanupTitle"), v.wcOn, () =>
            setCondition({ mode: v.wcOn ? "off" : "custom" })
          ),
          opts("worktreeCleanup.mode", wc.mode)
        )
      );
      const ownRules = wcOff ? this.countProjectCleanupRules() : 0;
      if (ownRules > 0) {
        rows.push(
          this.lcLinkRow(
            c,
            "set-wc-go-projects",
            "info",
            t("settings.lcProjectRules", { count: ownRules }),
            (_e, c2) => {
              this.scopeOnlyOverrides = false;
              this._reveal = "set-card-project-rules";
              this.selectTab("storage", c2);
            }
          )
        );
      }
      push("settledThreadCleanupAction", () =>
        this.row(
          c,
          "set-wc-act",
          t("settings.lcActionTitle"),
          t(LC_ACTIONS[v.action][1]),
          zedSeg(
            c,
            "wcact",
            Object.entries(LC_ACTIONS).map(([value, [label]]) => ({ value, label: t(label) })),
            v.action,
            (val) => set({ settledThreadCleanupAction: val }),
            { enabled: v.wcOn }
          ),
          wcOpts("settledThreadCleanupAction", v.action)
        )
      );
      rows.push(this.cardSubhead(c, { label: t("settings.lcRunsIfAny") }));
      push("worktreeCleanup.worktreeSettledAfterDays", () =>
        this.row(
          c,
          "set-wc-stld",
          t("settings.lcSettledDaysTitle"),
          t("settings.lcSettledDaysDesc"),
          zedStepper(
            c,
            "set-wc-stld",
            days(v.wcSettledDays, true),
            () => setCondition({ worktreeSettledAfterDays: stepList(settledDayOpts, v.wcSettledDays, -1) }),
            () => setCondition({ worktreeSettledAfterDays: stepList(settledDayOpts, v.wcSettledDays, 1) }),
            WC_DAYS_STEPPER_W,
            wcOff ? stepperOff : undefined
          ),
          wcOpts("worktreeCleanup.worktreeSettledAfterDays", v.wcSettledDays)
        )
      );
      push("worktreeCleanup.worktreeOnMerge", () =>
        this.row(
          c,
          "set-wc-mrg",
          t("settings.lcMergedTitle"),
          t("settings.lcMergedDesc"),
          sw(
            "set-wc-mrg",
            t("settings.lcMergedTitle"),
            v.wcOnMerge,
            () => setCondition({ worktreeOnMerge: !v.wcOnMerge }),
            v.wcOn
          ),
          wcOpts("worktreeCleanup.worktreeOnMerge", v.wcOnMerge)
        )
      );
      push("worktreeCleanup.worktreeUnchanged", () =>
        this.row(
          c,
          "set-wc-unch",
          t("settings.lcUnchangedTitle"),
          v.wcSettledDays != null && v.wcSettledDays > 0
            ? t("settings.lcUnchangedDescWait", { n: v.wcSettledDays })
            : t("settings.lcUnchangedDescNow"),
          sw(
            "set-wc-unch",
            t("settings.lcUnchangedTitle"),
            v.wcUnchanged,
            () => setCondition({ worktreeUnchanged: !v.wcUnchanged }),
            v.wcOn
          ),
          wcOpts("worktreeCleanup.worktreeUnchanged", v.wcUnchanged)
        )
      );
      rows.push(this.cardSubhead(c, { label: t("settings.lcSkipsIf") }));
      rows.push(
        this.lcLinkRow(
          c,
          "set-wc-go-protect",
          "info",
          t("settings.lcProtectLink", { value: t(LC_KEEP_LONG[v.keepWhen] || "settings.lcKeepUncommTitle") }),
          (_e, c2) => this.pickLcEdge("worktree", c2)
        )
      );
      if (v.wcOn && v.action === "archive_thread") {
        rows.push(
          this.lcLinkRow(c, "set-wc-go-archive", "archive", t("settings.lcArchiveLink"), () => {
            safeCloseOverlay(this.liveProps().overlay);
            run("mod.open", { name: "keep-archive" });
          })
        );
      }
      const runs = this.renderLcCleanupRuns(c, ms);
      if (runs.entries) rows.push(runs.entries);
      footer = runs.footer;
    } else if (id === "worktree") {
      // The switch that stops these rows is in another pane.
      if (wcOff) {
        rows.push(
          this.lcLinkRow(
            c,
            "set-wc-go-cleanup",
            "info",
            `${t("settings.lcCleanupTitle")}: ${t("settings.lcOff")}`,
            (_e, c2) => this.pickLcEdge("cleanup", c2)
          )
        );
      }
      push("worktreeCleanup.worktreeOnDelete", () =>
        this.row(
          c,
          "set-wc-del",
          t("settings.lcWtDeleteTitle"),
          t("settings.lcWtDeleteDesc"),
          sw(
            "set-wc-del",
            t("settings.lcWtDeleteTitle"),
            v.wcOnDelete,
            () => setCondition({ worktreeOnDelete: !v.wcOnDelete }),
            v.wcOn
          ),
          wcOpts("worktreeCleanup.worktreeOnDelete", v.wcOnDelete)
        )
      );
      push("worktreeCleanup.worktreeOnClose", () =>
        this.row(
          c,
          "set-wc-close",
          t("settings.lcWtCloseTitle"),
          t("settings.lcWtCloseDesc"),
          sw(
            "set-wc-close",
            t("settings.lcWtCloseTitle"),
            v.wcOnClose,
            () => setCondition({ worktreeOnClose: !v.wcOnClose }),
            v.wcOn
          ),
          wcOpts("worktreeCleanup.worktreeOnClose", v.wcOnClose)
        )
      );
      push("worktreeCleanup.worktreeKeepWhen", () =>
        this.row(
          c,
          "set-wc-keep",
          t("settings.lcProtectTitle"),
          t("settings.lcProtectDesc"),
          this.renderLcProtect(
            c,
            v.keepWhen,
            (val) =>
              // ‘Always remove’ never takes effect on one click (AGENTS.md contract).
              set({ worktreeCleanup: { worktreeKeepWhen: val } }, { always: val === "never" }),
            v.wcOn
          ),
          wcOpts("worktreeCleanup.worktreeKeepWhen", v.keepWhen, {
            stacked: true,
            warn: v.keepWhen === "never" && v.wcOn,
          })
        )
      );
    }
    return { rows, footer };
  }

  /** The snooze times: one row per time, then the quick-add buttons. */
  renderLcSnoozeTimes(c: ThemePalette, ms: Record<string, any>): Element {
    const fleet = this._rc?.fleet || getFleetSettings();
    const inMachineScope = Boolean(this._targetScope);
    const snzTargetScope = inMachineScope ? this._targetScope : null;
    const snzHasOverride = inMachineScope && hasScopeOverride(this._targetScope, "snoozePresets");
    const presets: SnoozePreset[] = (inMachineScope ? ms.snoozePresets : fleet.snoozePresets) || [];
    const removePreset = (idx: number) => {
      const next = presets.filter((_: SnoozePreset, i: number) => i !== idx);
      if (next.length > 0) this.updateScopeSettings(snzTargetScope, { snoozePresets: next });
    };
    const addQuickPreset = (p: SnoozePreset) => {
      if (presets.length >= 8) return;
      if (presets.some((x: SnoozePreset) => sameSnoozePreset(x, p))) return;
      this.updateScopeSettings(snzTargetScope, { snoozePresets: [...presets, p] });
    };
    const quick = (
      [
        [t("snooze.quick15m"), { id: "q-15m", kind: "after", minutes: 15 }],
        [t("snooze.quick30m"), { id: "q-30m", kind: "after", minutes: 30 }],
        [t("snooze.quick2h"), { id: "q-2h", kind: "after", minutes: 120 }],
        [t("snooze.quickToday21"), { id: "q-today-21", kind: "at", day: "today", time: "21:00" }],
        [t("snooze.quickTomorrow09"), { id: "q-tom-09", kind: "at", day: "tomorrow", time: "09:00" }],
      ] as Array<[string, SnoozePreset]>
    ).filter(([, p]) => !presets.some((x) => sameSnoozePreset(x, p)));
    const defaults: SnoozePreset[] = (DEFAULT_SETTINGS.snoozePresets as SnoozePreset[]) || [];
    const isDefault = presets.length === defaults.length && presets.every((p, i) => sameSnoozePreset(p, defaults[i]));
    const showReset = inMachineScope ? snzHasOverride : !isDefault;
    const scopePill = this.scopeBadge(c, "snoozePresets");
    return v_flex()
      .id("set-lc-snooze-times")
      .w_full()
      .when(Boolean(scopePill), (el) =>
        el.child(h_flex().w_full().px(12).py(6).relative().child(topRule(c)).child(scopePill!))
      )
      .children(
        presets.map((p: SnoozePreset, idx: number) => {
          const item = formatSnoozePresetItem(p);
          const desc = p.kind === "after" ? `${p.minutes}m` : `${p.day} ${p.time}`;
          return h_flex()
            .w_full()
            .min_h(36)
            .pl(UI.inset)
            .relative()
            .child(topRule(c))
            .items_stretch()
            .justify_between()
            .child(
              h_flex()
                .py(6)
                .gap(8)
                .items_center()
                .child(svg(I("clock")).size(UI.iconSm).text_color(c.muted))
                .child(
                  h_flex()
                    .gap(4)
                    .items_baseline()
                    .child(
                      div()
                        .text_size(UI.fsControl)
                        .text_color(c.fg)
                        .child(item ? item.label : desc)
                    )
                    .when(Boolean(item), (el) =>
                      el.child(div().text_size(UI.fsMeta).text_color(c.dim).child(`(${item!.sub})`))
                    )
                )
            )
            .child(
              zedIconBtn(c, {
                id: `snz-del-${idx}`,
                icon: "x",
                tip: t("settings.lcSnoozeRemoveTip"),
                size: UI.dlgHeadH,
                flush: true,
                onClick: () => removePreset(idx),
              })
            );
        })
      )
      .when((quick.length > 0 && presets.length < 8) || showReset, (el) =>
        el.child(
          h_flex()
            .w_full()
            .flex_wrap()
            .bg(c.popover)
            .children(
              // The buttons may wrap, so each has the height of a row rather than of the whole bar.
              [
                ...(presets.length < 8 ? quick : []).map(([lbl, preset]) =>
                  zedBtn(c, {
                    id: `snz-add-${preset.id}`,
                    label: lbl,
                    size: "xs",
                    flush: true,
                    onClick: () => addQuickPreset(preset),
                  })
                ),
                ...(showReset
                  ? [
                      zedBtn(c, {
                        id: "snz-reset",
                        label: t("common.resetToDefault"),
                        icon: "rotate-ccw",
                        size: "xs",
                        flush: true,
                        onClick: () => this.resetScopeSettings(snzTargetScope, "snoozePresets"),
                      }),
                    ]
                  : []),
              ].map((btn) => btn.h(36).border_r(1).border_t(1).border_color(c.popover))
            )
        )
      );
  }

  /** Projects in the shown scope whose own rule removes worktrees or threads. */
  countProjectCleanupRules(): number {
    const scopes = this._targetScope ? [this._targetScope] : this.getMachinesForScopeUi().map((m) => m.scope);
    let count = 0;
    for (const scope of scopes) {
      const ms = this.getScopeSettingsCached(scope);
      for (const [key, rule] of Object.entries(ms.projectCleanupOverrides || {})) {
        if (rule?.mode === "custom" && cleanupRuleActs(resolveCleanupRule(ms, key))) count += 1;
      }
    }
    return count;
  }

  /** Last cleanup run (summary + recent entries) and the ‘지금 규칙 실행’ footer, aggregated like the old cleanup card. */
  renderLcCleanupRuns(
    c: ThemePalette,
    ms: Record<string, any>
  ): {
    entries: Element | null;
    footer: Element;
  } {
    const inMachineScope = Boolean(this._targetScope);
    const isRemote = Boolean(this.targetMachine);
    const machinesUi = this.getMachinesForScopeUi();
    const st = this._rc?.state || getState();
    if (this._rc) this._rc.state = st;
    let lastRun: Record<string, any> | null = null;
    let running = false;
    if (inMachineScope) {
      const cleanSlice = isRemote ? st.cleanupByMachine?.[normalizeMachineKey(this.targetMachine)] : st.cleanup;
      lastRun = cleanSlice?.lastRun ?? null;
      running = Boolean(cleanSlice?.running);
    } else {
      const hostEntryGroups: Array<{ finishedAt: number; entries: Array<Record<string, any>> }> = [];
      let maxFinishedAt = 0;
      let totalRemoved = 0;
      let totalKept = 0;
      let totalFailed = 0;
      let hasAnyRun = false;
      const seenSlices = new Set<any>();
      for (const m of machinesUi) {
        const sl = m.machineName ? st.cleanupByMachine?.[normalizeMachineKey(m.machineName)] : st.cleanup;
        if (!sl || seenSlices.has(sl)) continue;
        seenSlices.add(sl);
        if (sl.running) running = true;
        const lr = sl.lastRun;
        if (!lr) continue;
        hasAnyRun = true;
        const finAt = Number(lr.finishedAt || 0);
        if (finAt > maxFinishedAt) maxFinishedAt = finAt;
        totalRemoved += Number(lr.counts?.removed || 0);
        totalKept += Number(lr.counts?.kept || 0);
        totalFailed += Number(lr.counts?.failed || 0);
        if (Array.isArray(lr.entries) && lr.entries.length > 0) {
          const hostPrefix = m.machineName ? `@${m.machineName} · ` : "";
          hostEntryGroups.push({
            finishedAt: finAt,
            entries: lr.entries.map((en: Record<string, any>) => {
              const rawTitle = String(en.title || en.tabId || "");
              const title = hostPrefix && !rawTitle.startsWith(hostPrefix) ? `${hostPrefix}${rawTitle}` : rawTitle;
              return { ...en, title };
            }),
          });
        }
      }
      if (hasAnyRun) {
        hostEntryGroups.sort((a, b) => b.finishedAt - a.finishedAt);
        // Round-robin across hosts so an 8-entry UI slice cannot hide another host's recent run.
        const mergedEntries: Array<Record<string, any>> = [];
        const maxLen = hostEntryGroups.reduce((mx, g) => Math.max(mx, g.entries.length), 0);
        for (let round = 0; round < maxLen; round++) {
          for (const g of hostEntryGroups) {
            if (round < g.entries.length) mergedEntries.push(g.entries[round]);
          }
        }
        lastRun = {
          finishedAt: maxFinishedAt,
          counts: { removed: totalRemoved, kept: totalKept, failed: totalFailed },
          entries: mergedEntries,
        };
      }
    }
    const canCleanupNow =
      anyCleanupRuleActive(ms) ||
      (!inMachineScope &&
        machinesUi.some((m) => m.online && anyCleanupRuleActive(this.getScopeSettingsCached(m.scope))));
    const targetOffline = Boolean(
      this.targetMachine && getMachineHealth(this.targetMachine).known && !getMachineHealth(this.targetMachine).online
    );
    const entries = lastRun?.entries?.length
      ? v_flex()
          .id("set-lc-cleanup-last")
          .w_full()
          .gap(0)
          .child(this.cardSubhead(c, { label: t("settings.secLastCleanup") }))
          .children(
            lastRun.entries.slice(0, 8).map((en: Record<string, any>) => {
              const outLabel =
                en.outcome === "kept"
                  ? t("settings.outcomeKept")
                  : en.outcome === "archived" || en.outcome === "archive_thread"
                    ? t("settings.outcomeArchived")
                    : en.outcome === "deleted" || en.outcome === "delete_thread"
                      ? t("settings.outcomeDeleted")
                      : en.outcome === "worktree_removed"
                        ? t("settings.outcomeWtRemoved")
                        : en.outcome;
              return h_flex()
                .px(12)
                .py(7)
                .relative()
                .child(topRule(c))
                .justify_between()
                .gap(10)
                .text_size(UI.fsSub)
                .child(flexTruncateText(en.title || en.tabId, { size: UI.fsSub, color: c.fg }))
                .child(div().text_color(c.muted).flex_none().child(`${outLabel} (${en.reason})`));
            })
          )
      : null;
    const footer = h_flex()
      .relative()
      .w_full()
      .min_h(SECTION_BAR_H)
      .pl(UI.inset)
      .justify_between()
      .items_stretch()
      .gap(10)
      .child(topRule(c))
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .gap(7)
          .items_center()
          .child(svg(I("info")).size(UI.iconSm).flex_none().text_color(c.muted))
          .child(
            flexTruncateText(
              lastRun
                ? t("settings.cleanupLastRun", {
                    age: formatSinceAge(lastRun.finishedAt),
                    removed: lastRun.counts.removed,
                    kept: lastRun.counts.kept,
                    failed: lastRun.counts.failed,
                  })
                : t("settings.cleanupNever"),
              { size: UI.fsSub, color: c.muted, flex: false }
            )
          )
      )
      .child(
        zedBtn(c, {
          id: "set-delete-now",
          label: running
            ? t("settings.cleanupRunning")
            : !this._targetScope && machinesUi.length > 1
              ? t("settings.lcRunRulesOnline")
              : t("settings.lcRunRules"),
          icon: running ? undefined : "play",
          flush: true,
          disabled: running || !canCleanupNow || targetOffline,
          confirmRequired: true,
          onClick: (_e, c2) => {
            if (!isKeepLayoutActive()) {
              this._keepLayoutRequired = true;
              c2?.notify?.();
              return;
            }
            if (running || !canCleanupNow) return;
            const activeScope = this._targetScope;
            const targetMachine = this.targetMachine;
            const hostsToRun: Array<string | null> = !activeScope
              ? this.getMachinesForScopeUi()
                  .filter((m) => m.online)
                  .map((m) => m.machineName)
              : [targetMachine];
            const targets = hostsToRun.length > 0 ? hostsToRun : [targetMachine];
            this._scope?.spawn(async (c3, isClosed) => {
              await Promise.all(targets.map((machineName) => runStorageCleanup({ force: true, machine: machineName })));
              if (!isClosed()) c3.notify();
            });
            c2?.notify?.();
          },
        })
      );
    return { entries, footer };
  }

  /** The detail pane under the separator: an empty hint, or the chosen edge's header and settings. */
  renderLcDetail(c: ThemePalette, ms: Record<string, any>): Element {
    const id = this._lcSel;
    if (!id) {
      return v_flex()
        .id("set-lc-detail-empty")
        .w_full()
        .flex_1()
        .min_h(96)
        .items_center()
        .justify_center()
        .child(
          h_flex()
            .gap(6)
            .items_center()
            .child(svg(I("pencil")).size(UI.iconSm).flex_none().text_color(c.dim))
            .child(div().text_size(UI.fsControl).text_color(c.dim).child(t("settings.lcDetailEmpty")))
        );
    }
    const v = this.lcScopeVals(ms);
    const [from, to] = lcEdgeEnds(id, v);
    const { rows, footer } = this.renderLcEdgeRows(c, id, ms);
    return v_flex()
      .id(`set-lc-detail-${id}`)
      .w_full()
      .child(
        this.sectionHead(
          c,
          `${from} → ${to}`,
          t(LC_EDGE_Q[id]),
          zedBtn(c, {
            id: "set-lc-detail-close",
            label: t("common.close"),
            icon: "x",
            size: "xs",
            flush: true,
            onClick: (_e, c2) => {
              this._lcSel = null;
              c2?.notify?.();
            },
          })
        )
      )
      .child(
        card(
          c,
          v_flex()
            .w_full()
            .children(rows)
            .when(Boolean(footer), (el) => el.child(footer!))
        )
      );
  }

  /** Says what a preset, an undo or a redo changed, and offers the way back. */
  renderToast(c: ThemePalette): Element | null {
    const toast = this._toast;
    if (!toast) return null;
    const { direction, entry } = toast;
    const name = this.changeName(entry);
    const text =
      direction === "edit"
        ? t("settings.lcApplied", { name, n: entry.change.kind === "scope" ? entry.change.before.length : 0 })
        : t(HISTORY_STEP[direction].done, { name });
    const back = direction === "undo" ? "redo" : "undo";
    return div()
      .absolute()
      .left(0)
      .right(0)
      .bottom(14)
      .flex()
      .justify_center()
      .child(
        h_flex()
          .id("set-toast")
          .relative()
          .max_w(settingsDialogW() - 2 * UI.inset)
          .top(this._enter.toast ? 8 : 0)
          .opacity(this._enter.toast ? 0 : 1)
          .transition("opacity", { duration: 240, easing: "ease-out" })
          .transition("top", { duration: 240, easing: "ease-out" })
          .h(UI.dlgHeadH)
          .pl(12)
          .gap(10)
          .items_center()
          .bg(c.popover)
          .border_1()
          .border_color(c.border)
          .text_color(c.fg)
          .text_size(UI.fsSub)
          .shadow_lg()
          .child(
            svg(I(direction === "edit" ? "check" : HISTORY_STEP[direction].icon))
              .size(UI.iconSm)
              .flex_none()
              .text_color(c.muted)
          )
          .child(flexTruncateText(text, { size: UI.fsSub, color: c.fg, flex: false }))
          .child(
            zedBtn(c, {
              id: `set-toast-${back}`,
              label: t(HISTORY_STEP[back].label),
              variant: "default",
              flush: true,
              onClick: (_e, c2) => {
                this._toast = null;
                if (direction === "edit") this.undoLcPreset(entry, c2);
                else this.stepHistory(back, c2);
                c2?.notify?.();
              },
            })
          )
      );
  }

  /** In place of a tab's settings: this machine has none of its own, and a way back to all of them. */
  renderScopeEmpty(c: ThemePalette, text: string): Element {
    return h_flex()
      .w_full()
      .pl(UI.inset)
      .bg(c.popover)
      .items_stretch()
      .justify_between()
      .gap(10)
      .child(div().min_w(0).py(12).text_size(UI.fsControl).text_color(c.muted).child(text))
      .child(
        zedBtn(c, {
          id: "set-scope-empty-show-all",
          label: t("settings.scopeShowAll"),
          size: "xs",
          flush: true,
          onClick: (_e, c2) => {
            this.scopeOnlyOverrides = false;
            c2.notify();
          },
        })
      );
  }

  /** Scope banners above the lifecycle tab, and the empty state when a machine has no lifecycle overrides. */
  renderLcBanners(c: ThemePalette): { banners: Element[]; empty: Element | null } {
    const scopeBanner = this.renderScopeBanner(c, AUTOMATION_OVERRIDE_KEYS);
    const offlineBanner = this.renderOfflineBanner(c);
    const banners = [scopeBanner, offlineBanner].filter(Boolean) as Element[];
    const tabOvCount = this._targetScope ? countScopeOverrides(this._targetScope, AUTOMATION_OVERRIDE_KEYS) : 0;
    if (!(this._targetScope && this.scopeOnlyOverrides && tabOvCount === 0)) return { banners, empty: null };
    return { banners, empty: this.renderScopeEmpty(c, t("settings.scopeEmptyAutomation")) };
  }

  /**
   * Presets and graph stay put and only the detail pane scrolls, unless the dialog leaves the pane less
   * than LC_DETAIL_MIN px, when the whole tab scrolls as a page.
   */
  renderLifecycleTab(c: ThemePalette): Element {
    const ms: Record<string, any> = this.getScopeSettingsCached(this._targetScope);
    const { banners, empty } = this.renderLcBanners(c);
    const main = empty
      ? v_flex().w_full().child(this.renderLcGraphHead(c, "")).child(empty)
      : measureHeight(
          v_flex().id("set-lc-main").w_full().flex_none().child(this.renderLcTop(c, ms)),
          this._lcH,
          "top",
          () => Boolean(this._closed)
        );
    // Banners slide open inside the body and push the content down; the dialog keeps its size.
    const top = v_flex()
      .id("set-lc-top")
      .w_full()
      .flex_none()
      .child(this.bannerReveal("set-lc-banners", banners))
      .child(main);
    const page = (children: Element[]) =>
      zedScrollRegion(v_flex(), "set-body-scroll-automation", this.tabScrolls.automation, {
        trackScroll: true,
        bar: "fill",
        children,
        padY: [0, empty ? 16 : 0],
      });
    if (empty) return page([top]);

    const sep = div().w_full().flex_none().border_t(1).border_color(c.borderStrong);
    const pane = v_flex()
      .w_full()
      .relative()
      .top(this._enter.lcPane ? 6 : 0)
      .opacity(this._enter.lcPane ? 0 : 1)
      .transition("opacity", { duration: 150, easing: "ease-out" })
      .transition("top", { duration: 150, easing: "ease-out" })
      .child(this.renderLcDetail(c, ms));
    if (this.lcFlowMode()) {
      return page([
        top,
        sep,
        v_flex().w_full().min_h(160).pb(14).child(pane),
        div().id("set-lc-flow-end").w_full().h(1).flex_none(),
      ]);
    }
    return v_flex()
      .id("set-body-scroll-automation")
      .flex_1()
      .min_h(0)
      .w_full()
      .overflow_hidden()
      .child(v_flex().w_full().flex_none().child(top).child(sep))
      .child(
        zedScrollRegion(v_flex(), "set-lc-detail-scroll", this.lcDetailScroll, {
          trackScroll: true,
          bar: "fill",
          children: [pane],
          padY: [0, 14],
        })
      );
  }

  renderStorageTab(c: ThemePalette, s: KeepSettingsData, cx: Context): Element {
    return sectionsColumn(this.storageSections(c, s, cx));
  }

  /** Storage tab blocks, keyed by card id; the scope banners ride on top of the first block. */
  storageSections(c: ThemePalette, s: KeepSettingsData, cx: Context): TabSection[] {
    this.syncAnsweredLocations();
    const hl = Boolean(s.uxHighlightNeedsYou);
    const ms = this.getScopeSettingsCached(this._targetScope);
    const fleet = this._rc?.fleet || getFleetSettings();
    const inMachineScope = Boolean(this._targetScope);
    const isRemote = Boolean(this.targetMachine);
    const machinesUi = this.getMachinesForScopeUi();
    const baseFetchMin = inMachineScope ? fleet.gitAutoFetchMinutes : DEFAULT_SETTINGS.gitAutoFetchMinutes;
    const settledDayOpts: Array<number | null> = [null, 0, 1, 3, 7, 14, 30];
    const stepList = <T>(list: T[], cur: T, dir: number): T => {
      const i = list.indexOf(cur);
      const idx = i === -1 ? 0 : i;
      return list[Math.max(0, Math.min(list.length - 1, idx + dir))];
    };
    const showKey = (key: string): boolean =>
      !(this._targetScope && this.scopeOnlyOverrides && !hasScopeOverride(this._targetScope, key));

    const scopeBanner = this.renderScopeBanner(c, STORAGE_OVERRIDE_KEYS);
    const offlineBanner = this.renderOfflineBanner(c);

    // Paths & Git Auto-Fetch Card
    const fetchMinutes = ms.gitAutoFetchMinutes;
    const fetchModified = inMachineScope
      ? hasScopeOverride(this._targetScope, "gitAutoFetchMinutes") || fetchMinutes !== baseFetchMin
      : fetchMinutes !== DEFAULT_SETTINGS.gitAutoFetchMinutes;
    const fetchIntervalOptions = (minutes: number, allowOff: boolean) => {
      const values = allowOff ? [0, 5, 15, 30, 60] : [5, 15, 30, 60];
      if (!values.includes(minutes)) values.push(minutes);
      return values.map((n) => ({ value: String(n), label: n === 0 ? t("common.off") : t("time.min", { n }) }));
    };

    const renderLocRow = (
      idPrefix: string,
      key: string,
      title: string,
      desc: string,
      inputRef: InputState
    ): Element | null => {
      if (!showKey(key)) return null;
      const curVal = String(ms[key] || "");
      const isMod = inMachineScope ? hasScopeOverride(this._targetScope, key) : Boolean(curVal);
      return this.row(
        c,
        idPrefix,
        title,
        desc,
        h_flex()
          .h(UI.ctlH)
          .items_stretch()
          .child(
            zedInputBar(c, {
              id: `${idPrefix}-input`,
              label: title,
              input: inputRef,
              cx,
              flush: true,
              minW: 200,
              maxW: 200,
            }).h_full()
          )
          .child(
            zedBtn(c, {
              id: `${idPrefix}-pick`,
              label: t("newProject.browse"),
              icon: "folder",
              flush: true,
              onClick: (_e, c2) => {
                if (!isKeepLayoutActive()) {
                  this._keepLayoutRequired = true;
                  c2?.notify?.();
                  return;
                }
                const targetMachine = this.targetMachine;
                const clickedScope = this._targetScope;
                // What was typed gives way to the folder that is picked now.
                if (this._pendingLocEdits.has(key)) {
                  this.cancelPendingLocEdit(key);
                  this.syncLocationInputsForScope(key);
                }
                if (!targetMachine) {
                  this._scope?.spawn?.(async (c3) => {
                    const picked = await pickFolder({ prompt: t("settings.locPickPrompt") }).catch(() => null);
                    if (this._closed || !picked || !isKeepLayoutActive()) return;
                    if (this._targetScope !== clickedScope) return;
                    let resolved = picked;
                    if (!clickedScope) {
                      const rawHome = String((typeof home === "function" ? home() : "") || "").replace(/[\\/]+$/, "");
                      const normPicked = picked.replace(/[\\/]+$/, "");
                      if (rawHome) {
                        if (normPicked === rawHome) resolved = "~";
                        else if (normPicked.startsWith(`${rawHome}/`) || normPicked.startsWith(`${rawHome}\\`)) {
                          resolved = `~/${normPicked.slice(rawHome.length + 1).replace(/\\/g, "/")}`;
                        }
                      }
                    }
                    this.setLocationSetting(key, inputRef, resolved, c3);
                  });
                } else {
                  const targetCx = c2 || cx;
                  this.browsingLoc = { key, inputRef, title };
                  this.browser.open(targetMachine, curVal || "~", targetCx);
                  this.browser.filterInput.focus();
                  targetCx?.notify?.();
                }
              },
            })
          ),
        {
          scopeKey: key,
          highlightNeeds: hl,
          resetAction: isMod
            ? (_e, c2) => {
                this.cancelPendingLocEdit(key);
                if (!this.resetScopeSettings(this._targetScope, key)) {
                  const base: Record<string, any> = inMachineScope ? getFleetSettings() : DEFAULT_SETTINGS;
                  this._locAsked = { scope: this._targetScope, key, value: String(base[key] || "") };
                }
                this.syncLocationInputsForScope(key);
                (c2 || cx)?.notify?.();
              }
            : null,
        }
      );
    };

    const pathsRows: Element[] = [];
    const locP = renderLocRow(
      "set-loc-projects",
      "projectsBaseDir",
      t("settings.locProjectsTitle"),
      t("settings.locProjectsDesc"),
      this.projectsDirInput
    );
    const locW = renderLocRow(
      "set-loc-worktrees",
      "worktreeBaseDir",
      t("settings.locWorktreesTitle"),
      t("settings.locWorktreesDesc"),
      this.worktreeDirInput
    );
    const locS = renderLocRow(
      "set-loc-scratch",
      "scratchBaseDir",
      t("settings.locScratchTitle"),
      t("settings.locScratchDesc"),
      this.scratchDirInput
    );
    if (locP) pathsRows.push(locP);
    if (locW) pathsRows.push(locW);
    if (locS) pathsRows.push(locS);
    if (showKey("gitAutoFetchMinutes")) {
      pathsRows.push(
        this.row(
          c,
          "git-auto-fetch",
          t("settings.gitAutoFetchTitle"),
          t("settings.gitAutoFetchDesc"),
          zedSeg(c, "git-auto-fetch", fetchIntervalOptions(fetchMinutes, true), String(fetchMinutes), (v) =>
            this.updateScopeSettings(this._targetScope, { gitAutoFetchMinutes: Number(v) })
          ),
          {
            scopeKey: "gitAutoFetchMinutes",
            dimOff: fetchMinutes === 0,
            highlightNeeds: hl,
            resetAction: fetchModified ? () => this.resetScopeSettings(this._targetScope, "gitAutoFetchMinutes") : null,
          }
        )
      );
    }

    // Without its own values a machine shows a note here while only overrides are listed.
    const pathsCard = this.section(c, {
      id: "set-card-paths-git",
      icon: "folder-open",
      title: t("settings.cardPathsGitTitle"),
      hint: t("settings.cardPathsGitSub"),
      rightEl: this.renderTabScope(c),
      bodyEl: pathsRows.length
        ? v_flex().w_full().gap(0).children(pathsRows)
        : this.renderScopeEmpty(c, t("settings.scopeEmptyStorage")),
    });

    // Unified Project Exceptions Card (Cleanup + Fetch)
    const projScope =
      this._targetScope === null ? null : this._targetScope === LOCAL_SCOPE_ID ? null : this._targetScope;
    const st = this._rc?.state || getState();
    const allProjs = this.getAllProjectsCached(st);
    const projList: Array<{
      scope: string;
      machineLabel: string;
      ovKey: string;
      name: string;
      folder: string;
      seed?: string | null;
      color?: Color | null;
      faviconPath?: string | null;
      faviconMachine?: string | null;
      icon?: string | null;
    }> = [];
    const seenOv = new Set<string>();
    for (const pr of allProjs) {
      if (pr.isScratch || !pr.folder) continue;
      if (this._targetScope !== null && (pr.machine ?? null) !== projScope) continue;
      const ovKey = projectOverrideKeyForProject(pr);
      if (!ovKey || seenOv.has(ovKey)) continue;
      seenOv.add(ovKey);
      const prScope = pr.machine ? pr.machine : LOCAL_SCOPE_ID;
      // The sidebar and header draw the unified project, so its identity, color and icon apply here too.
      const up = findUnifiedProjectByKey(pr.key, st);
      projList.push({
        scope: prScope,
        machineLabel: pr.machine ? `@${pr.machine}` : t("common.thisComputer"),
        ovKey,
        name: pr.name || ovKey,
        folder: pr.folder,
        seed: up?.repoIdentity || up?.projectId || pr.key,
        color: up?.color || pr.color || null,
        faviconPath: up?.faviconPath || pr.faviconPath || null,
        faviconMachine: up?.faviconPath ? up.faviconMachine : pr.machine || null,
        icon: up?.icon || pr.icon || null,
      });
    }
    // Include persisted override entries when viewing matching host scope even before workspace opens.
    const scopesForOrphans = this._targetScope ? [this._targetScope] : machinesUi.map((m) => m.scope);
    for (const sc of scopesForOrphans) {
      const pMs = this.getScopeSettingsCached(sc);
      const mkPrefix = sc === LOCAL_SCOPE_ID ? "local::" : `${sc}::`;
      for (const mapObj of [
        pMs.projectCleanupOverrides || {},
        pMs.projectGitAutoFetchOverrides || {},
        pMs.projectHandoffOverrides || {},
      ]) {
        for (const [k, rule] of Object.entries(mapObj)) {
          if (seenOv.has(k) || !rule || typeof rule !== "object" || !k.startsWith(mkPrefix)) continue;
          seenOv.add(k);
          const folder = k.slice(mkPrefix.length);
          const name = folder.split("/").filter(Boolean).pop() || folder;
          projList.push({
            scope: sc,
            machineLabel: this.scopeLabel(sc),
            ovKey: k,
            name,
            folder,
          });
        }
      }
    }

    const customProjCount = projList.filter((p) => {
      const pMs = this.getScopeSettingsCached(p.scope);
      return Boolean(
        pMs.projectCleanupOverrides?.[p.ovKey] ||
          pMs.projectGitAutoFetchOverrides?.[p.ovKey] ||
          pMs.projectHandoffOverrides?.[p.ovKey]
      );
    }).length;

    const pcInheritLabel = t("settings.pcInherit");
    const pcCustomLabel = t("settings.pcCustom");
    const onOff = (on: boolean) => t(on ? "settings.lcOn" : "settings.lcOff");
    const hoModeLabel: Record<string, string> = {
      auto: t("settings.handoffModeAutoShort"),
      native_only: t("settings.handoffModeNativeShort"),
      handoff_only: t("settings.handoffModeHandoffShort"),
      offline_summary: t("settings.handoffModeOfflineShort"),
    };
    // `inherited` is what Default stands for on the machine of the project.
    const ruleGroup = (id: string, label: string, inherited: string, control: Element) =>
      v_flex()
        .id(id)
        .tooltip(`${pcInheritLabel}: ${inherited}`)
        .flex_none()
        .border_l(1)
        .border_color(c.popover)
        .child(div().px(UI.inset).pt(6).pb(4).text_size(UI.fsSub).text_color(c.muted).child(label))
        .child(h_flex().px(UI.inset).pb(8).child(control));
    // The rows of a custom rule start under the project name, on the tone of a card's head.
    const editor = () => v_flex().w_full().bg(c.chrome);
    const editorRow = { bg: c.chrome, indent: PROJECT_ICON + 10 };
    const projWarnNeverLabel = t("settings.projWarnNever");
    const projResetTip = t("settings.projReset");
    const ruleModeOpts = [
      { value: "inherit", label: pcInheritLabel },
      { value: "off", label: t("settings.pcOff") },
      { value: "custom", label: pcCustomLabel },
    ];
    const hoProjModeOpts = [
      { value: "inherit", label: pcInheritLabel },
      { value: "custom", label: pcCustomLabel },
    ];
    const projCard = this.section(c, {
      id: "set-card-project-rules",
      icon: "folder",
      tone: "violet",
      title: t("settings.cardProjectRulesTitle"),
      hint: t("settings.cardProjectRulesSub"),
      rightEl:
        customProjCount > 0
          ? headPill(
              zedPill(c, {
                label: t("settings.scopeBadgeCustomCount", { count: customProjCount }),
                tone: "accent",
                size: "xs",
              })
            )
          : null,
      bodyEl:
        projList.length === 0
          ? v_flex()
              .w_full()
              .h(96)
              .child(zedEmpty(c, { title: t("settings.pcEmpty") }))
          : v_flex()
              .w_full()
              .gap(0)
              .children(
                projList.map((proj, idx) => {
                  const pMs = this.getScopeSettingsCached(proj.scope);
                  const pWc = pMs.worktreeCleanup || DEFAULT_WORKTREE_CLEANUP;
                  const pFetchDefault = pMs.gitAutoFetchMinutes ?? DEFAULT_SETTINGS.gitAutoFetchMinutes;
                  const rawC = pMs.projectCleanupOverrides?.[proj.ovKey];
                  const cMode = !rawC || rawC.mode === "inherit" ? "inherit" : rawC.mode === "off" ? "off" : "custom";
                  const effC =
                    cMode === "custom"
                      ? resolveCleanupRule({ ...pMs, projectCleanupOverrides: { [proj.ovKey]: rawC } }, proj.ovKey)
                      : { ...OFF_WORKTREE_CLEANUP_DEFAULTS, ...pWc, mode: "custom" };
                  const rawF = pMs.projectGitAutoFetchOverrides?.[proj.ovKey];
                  const fMode = rawF?.mode ?? "inherit";
                  const fMin = rawF?.mode === "custom" ? rawF.minutes : pFetchDefault || 15;
                  const rawHo = pMs.projectHandoffOverrides?.[proj.ovKey];
                  const hoProjMode = rawHo && typeof rawHo === "object" ? "custom" : "inherit";
                  const effHo = {
                    ...DEFAULT_SESSION_HANDOFF,
                    ...(pMs.sessionHandoff || {}),
                    ...(hoProjMode === "custom" ? rawHo : {}),
                  };
                  const isNever = cMode === "custom" && effC.worktreeKeepWhen === "never";

                  const setPcRule = (nextRule: Record<string, any> | null, direct = false) =>
                    this.updateScopeSettings(
                      proj.scope,
                      { projectCleanupOverrides: { [proj.ovKey]: nextRule } },
                      { direct }
                    );
                  const patchPc = (patch: Record<string, any>) => setPcRule(projectCleanupFieldPatch(patch));
                  // The rows above the conditions show what they lead to, so a condition acts at once.
                  const setPcCondition = (patch: Record<string, any>) =>
                    setPcRule(projectCleanupFieldPatch(patch), true);
                  const setPfRule = (nextRule: { mode: "off" } | { mode: "custom"; minutes: number } | null) =>
                    this.updateScopeSettings(proj.scope, { projectGitAutoFetchOverrides: { [proj.ovKey]: nextRule } });
                  const setPhoRule = (nextRule: Record<string, any> | null) =>
                    this.updateScopeSettings(proj.scope, { projectHandoffOverrides: { [proj.ovKey]: nextRule } });
                  const patchPho = (patch: Record<string, any>) =>
                    setPhoRule({ ...(rawHo && typeof rawHo === "object" ? rawHo : {}), ...patch });

                  const hasOwn = cMode !== "inherit" || fMode !== "inherit" || hoProjMode !== "inherit";
                  const pcRow = (idPrefix: string, title: string, control: RowEnd) =>
                    this.row(c, idPrefix, title, null, control, editorRow);
                  return v_flex()
                    .id(`pc-proj-${idx}`)
                    .w_full()
                    .relative()
                    .child(topRule(c))
                    .child(
                      h_flex()
                        .w_full()
                        .pl(UI.inset)
                        .items_stretch()
                        .justify_between()
                        .flex_wrap()
                        .child(
                          h_flex()
                            .flex_1()
                            .min_w(180)
                            .py(6)
                            .gap(10)
                            .items_center()
                            .child(
                              renderProjectIcon(proj.name, {
                                size: PROJECT_ICON,
                                c,
                                color: proj.color || null,
                                faviconPath: proj.faviconPath || null,
                                faviconMachine: proj.faviconMachine || null,
                                icon: proj.icon || null,
                                seed: proj.seed || proj.name,
                                showFavicons: s.showRepoFavicons !== false,
                              })
                            )
                            .child(
                              v_flex()
                                .flex_1()
                                .min_w(0)
                                .gap(2)
                                .child(
                                  h_flex()
                                    .gap(6)
                                    .items_center()
                                    .flex_wrap()
                                    .child(div().text_size(UI.fsControl).text_color(c.fg).child(proj.name))
                                    .when(!this._targetScope && machinesUi.length > 1, (el) =>
                                      el.child(zedPill(c, { label: proj.machineLabel, tone: "neutral", size: "xs" }))
                                    )
                                    .when(isNever, (el) =>
                                      el.child(zedPill(c, { label: projWarnNeverLabel, tone: "error", size: "xs" }))
                                    )
                                )
                                .child(
                                  div()
                                    .id(`pc-proj-${idx}-folder`)
                                    .max_w_full()
                                    .tooltip(proj.folder)
                                    .child(
                                      flexTruncateText(
                                        shortFolder(proj.folder, proj.scope === LOCAL_SCOPE_ID ? null : proj.scope),
                                        { size: UI.fsSub, color: c.dim, flex: false }
                                      )
                                    )
                                )
                            )
                        )
                        .child(
                          h_flex()
                            .min_w(0)
                            .max_w_full()
                            .items_stretch()
                            .flex_wrap()
                            // Always there, so the first override does not move the choices.
                            .child(
                              h_flex()
                                .w(UI.dlgHeadH)
                                .flex_none()
                                .items_stretch()
                                .when(hasOwn, (el) =>
                                  el.child(
                                    zedIconBtn(c, {
                                      id: `pc-reset-${idx}`,
                                      icon: "rotate-ccw",
                                      tip: projResetTip,
                                      size: UI.dlgHeadH,
                                      flush: true,
                                      onClick: () => {
                                        const own = { [proj.ovKey]: null };
                                        this.updateScopeSettings(proj.scope, {
                                          projectCleanupOverrides: own,
                                          projectGitAutoFetchOverrides: own,
                                          projectHandoffOverrides: own,
                                        });
                                      },
                                    })
                                  )
                                )
                            )
                            .child(
                              ruleGroup(
                                `pc-cleanup-${idx}`,
                                t("settings.pcCleanup"),
                                onOff(pWc.mode !== "off"),
                                zedSeg(c, `pcmode-${idx}`, ruleModeOpts, cMode, (v) => {
                                  if (v === "inherit") setPcRule(null);
                                  else if (v === "off") setPcRule({ mode: "off" });
                                  else {
                                    // Start from the values in force: what waits behind a switched-off rule stays there.
                                    const base = pWc.mode === "custom" ? pWc : OFF_WORKTREE_CLEANUP_DEFAULTS;
                                    setPcRule({
                                      ...base,
                                      mode: "custom",
                                      worktreeKeepWhen:
                                        base.worktreeKeepWhen === "never"
                                          ? "uncommitted-changes"
                                          : base.worktreeKeepWhen,
                                    });
                                  }
                                })
                              )
                            )
                            .child(
                              ruleGroup(
                                `pc-fetch-${idx}`,
                                t("settings.gitAutoFetchTitle"),
                                pFetchDefault ? t("time.min", { n: pFetchDefault }) : onOff(false),
                                zedSeg(c, `pc-fetch-mode-${idx}`, ruleModeOpts, fMode, (v) => {
                                  if (v === "inherit") setPfRule(null);
                                  else if (v === "off") setPfRule({ mode: "off" });
                                  else setPfRule({ mode: "custom", minutes: fMin });
                                })
                              )
                            )
                            .child(
                              ruleGroup(
                                `pc-handoff-${idx}`,
                                t("settings.pcHandoffLabel"),
                                hoModeLabel[pMs.sessionHandoff?.mode || "auto"],
                                zedSeg(c, `pc-handoff-mode-${idx}`, hoProjModeOpts, hoProjMode, (v) => {
                                  if (v === "inherit") setPhoRule(null);
                                  else setPhoRule({ ...DEFAULT_SESSION_HANDOFF, ...(pMs.sessionHandoff || {}) });
                                })
                              )
                            )
                        )
                    )
                    .child(
                      this.animatedReveal(
                        `set-pc-reveal-${proj.ovKey}`,
                        cMode === "custom",
                        cMode === "custom"
                          ? editor()
                              .child(
                                this.row(
                                  c,
                                  `pc-keep-${idx}`,
                                  t("settings.wcKeepTitle"),
                                  null,
                                  isNever
                                    ? zedBtn(c, {
                                        id: `pc-keep-restore-${idx}`,
                                        label: t("settings.restoreSafeProtection"),
                                        flush: true,
                                        onClick: () => patchPc({ worktreeKeepWhen: "uncommitted-changes" }),
                                      })
                                    : zedSeg(
                                        c,
                                        `pc-keep-${idx}`,
                                        [
                                          { value: "any-local-files", label: t("settings.wcKeepAny") },
                                          { value: "uncommitted-changes", label: t("settings.wcKeepUncomm") },
                                          { value: "tracked-changes", label: t("settings.wcKeepTracked") },
                                        ],
                                        effC.worktreeKeepWhen || "uncommitted-changes",
                                        (v) => patchPc({ worktreeKeepWhen: v })
                                      ),
                                  { ...editorRow, warn: isNever }
                                )
                              )
                              .child(
                                this.row(
                                  c,
                                  `pc-act-${idx}`,
                                  t("settings.lcActionTitle"),
                                  t(LC_ACTIONS[pMs.settledThreadCleanupAction || "delete_thread"][1]),
                                  {
                                    insetEl: div()
                                      .text_size(UI.fsControl)
                                      .text_color(c.fg)
                                      .child(t(LC_ACTIONS[pMs.settledThreadCleanupAction || "delete_thread"][0])),
                                  },
                                  editorRow
                                )
                              )
                              .child(
                                pcRow(
                                  `pc-stld-${idx}`,
                                  t("settings.wcStldTitle"),
                                  zedStepper(
                                    c,
                                    `pc-stld-${idx}`,
                                    effC.worktreeSettledAfterDays == null
                                      ? t("common.off")
                                      : effC.worktreeSettledAfterDays === 0
                                        ? t("time.zeroDaysNow")
                                        : t("time.daysCount", { n: effC.worktreeSettledAfterDays }),
                                    () =>
                                      setPcCondition({
                                        worktreeSettledAfterDays: stepList(
                                          settledDayOpts,
                                          effC.worktreeSettledAfterDays,
                                          -1
                                        ),
                                      }),
                                    () =>
                                      setPcCondition({
                                        worktreeSettledAfterDays: stepList(
                                          settledDayOpts,
                                          effC.worktreeSettledAfterDays,
                                          1
                                        ),
                                      }),
                                    WC_DAYS_STEPPER_W
                                  )
                                )
                              )
                              .child(
                                pcRow(
                                  `pc-del-${idx}`,
                                  t("settings.wcDelTitle"),
                                  rowSwitch(
                                    c,
                                    `pc-del-${idx}`,
                                    Boolean(effC.worktreeOnDelete),
                                    () => setPcCondition({ worktreeOnDelete: !effC.worktreeOnDelete }),
                                    { label: `${proj.name}: ${t("settings.wcDelTitle")}` }
                                  )
                                )
                              )
                              .child(
                                pcRow(
                                  `pc-close-${idx}`,
                                  t("settings.wcCloseTitle"),
                                  rowSwitch(
                                    c,
                                    `pc-close-${idx}`,
                                    Boolean(effC.worktreeOnClose),
                                    () => setPcCondition({ worktreeOnClose: !effC.worktreeOnClose }),
                                    { label: `${proj.name}: ${t("settings.wcCloseTitle")}` }
                                  )
                                )
                              )
                              .child(
                                pcRow(
                                  `pc-mrg-${idx}`,
                                  t("settings.wcMrgTitle"),
                                  rowSwitch(
                                    c,
                                    `pc-mrg-${idx}`,
                                    Boolean(effC.worktreeOnMerge),
                                    () => setPcCondition({ worktreeOnMerge: !effC.worktreeOnMerge }),
                                    { label: `${proj.name}: ${t("settings.wcMrgTitle")}` }
                                  )
                                )
                              )
                              .child(
                                pcRow(
                                  `pc-unch-${idx}`,
                                  t("settings.wcUnchTitle"),
                                  rowSwitch(
                                    c,
                                    `pc-unch-${idx}`,
                                    Boolean(effC.worktreeUnchanged),
                                    () => setPcCondition({ worktreeUnchanged: !effC.worktreeUnchanged }),
                                    { label: `${proj.name}: ${t("settings.wcUnchTitle")}` }
                                  )
                                )
                              )
                          : div(),
                        { duration: 200, opacityDuration: 150 }
                      )
                    )
                    .child(
                      this.animatedReveal(
                        `set-pc-fetch-reveal-${proj.ovKey}`,
                        fMode === "custom",
                        fMode === "custom"
                          ? editor().child(
                              pcRow(
                                `pc-fetch-interval-${idx}`,
                                t("settings.pcFetchInterval"),
                                zedSeg(
                                  c,
                                  `pc-fetch-interval-${idx}`,
                                  fetchIntervalOptions(fMin, false),
                                  String(fMin),
                                  (v) => setPfRule({ mode: "custom", minutes: Number(v) })
                                )
                              )
                            )
                          : div(),
                        { duration: 200, opacityDuration: 150 }
                      )
                    )
                    .child(
                      this.animatedReveal(
                        `set-pho-reveal-${proj.ovKey}`,
                        hoProjMode === "custom",
                        hoProjMode === "custom"
                          ? editor()
                              .child(
                                pcRow(
                                  `pc-ho-mode-${idx}`,
                                  `${t("settings.pcHandoffLabel")} · ${t("settings.handoffMode")}`,
                                  zedSeg(
                                    c,
                                    `pc-ho-mode-${idx}`,
                                    [
                                      { value: "auto", label: t("settings.handoffModeAutoShort") },
                                      { value: "native_only", label: t("settings.handoffModeNativeShort") },
                                      { value: "handoff_only", label: t("settings.handoffModeHandoffShort") },
                                      { value: "offline_summary", label: t("settings.handoffModeOfflineShort") },
                                    ],
                                    effHo.mode || "auto",
                                    (v) => patchPho({ mode: v })
                                  )
                                )
                              )
                              .child(
                                pcRow(
                                  `pc-ho-disp-${idx}`,
                                  `${t("settings.pcHandoffLabel")} · ${t("settings.handoffDisposition")}`,
                                  zedSeg(
                                    c,
                                    `pc-ho-disp-${idx}`,
                                    [
                                      { value: "settle_unload", label: t("settings.handoffDispSettleShort") },
                                      { value: "archive", label: t("settings.handoffDispArchiveShort") },
                                      { value: "keep_live", label: t("settings.handoffDispKeepLiveShort") },
                                    ],
                                    effHo.sourceDisposition || "settle_unload",
                                    (v) => patchPho({ sourceDisposition: v })
                                  )
                                )
                              )
                          : div(),
                        { duration: 200, opacityDuration: 150 }
                      )
                    );
                })
              ),
    });

    // The banners slide in inside the first block, so no gap opens above them while there are none.
    const banners = this.bannerReveal(
      "set-st-banners",
      [scopeBanner, offlineBanner].filter((el): el is Element => el !== null)
    );
    const sections: TabSection[] = [["set-card-paths-git", v_flex().w_full().child(banners).child(pathsCard)]];
    if (!this._targetScope || !this.scopeOnlyOverrides) sections.push(["set-card-project-rules", projCard]);
    return sections;
  }

  renderSystemTab(c: ThemePalette): Element {
    return sectionsColumn(this.systemSections(c));
  }

  /** System tab cards, keyed by card id. */
  systemSections(c: ThemePalette): TabSection[] {
    const coreVer = updates()?.core?.version;
    const opts = getMachineOptions();
    const remotes = opts.filter((m): m is MachineOption & { name: string } => m.name !== null);
    const dStatus = getDaemonStatus();
    const dPeers = getDaemonPeers();
    const rng = dStatus.serverSchemaRange;
    const daemonStatusText =
      dStatus.status === "connected"
        ? t("daemon.connected", {
            version: dStatus.serverVersion || CLIENT_RELEASE_VERSION,
            schema: dStatus.negotiatedSchema ?? CLIENT_SCHEMA_VERSION,
          })
        : dStatus.status === "connecting"
          ? t("daemon.connecting")
          : dStatus.status === "incompatible"
            ? dStatus.errorCode === "client_too_old"
              ? t("daemon.clientTooOld", {
                  min: rng?.min ?? "?",
                  max: rng?.max ?? "?",
                  client: dStatus.clientSchema || CLIENT_SCHEMA_VERSION,
                })
              : t("daemon.serverTooOld", {
                  min: rng?.min ?? "?",
                  max: rng?.max ?? "?",
                  client: dStatus.clientSchema || CLIENT_SCHEMA_VERSION,
                })
            : t("daemon.offline");
    const daemonTone = machineTone(dStatus.status);
    const localHostLabel = getLocalHostLabel();
    const localRowTitle =
      localHostLabel && localHostLabel !== t("common.thisComputer")
        ? `${t("common.thisComputer")} (${localHostLabel})`
        : t("common.thisComputer");
    const localPillLabel =
      dStatus.status === "connected"
        ? t("settings.online")
        : dStatus.status === "connecting"
          ? t("settings.machineStateConnecting")
          : dStatus.status === "incompatible"
            ? dStatus.errorCode || "incompatible"
            : t("settings.machineStateOffline");
    const peerByName = new Map(dPeers.filter((p) => p?.name).map((p) => [p.name, p]));
    const machinesUi = this.getMachinesForScopeUi();
    const multiHost = this.hasScopeSwitchUi();
    const localOvCount = this.countTotalOverridesCached(LOCAL_SCOPE_ID);

    const stateLabel = (st: string): string => {
      if (st === "connecting") return t("settings.machineStateConnecting");
      if (st === "needs_login") return t("settings.machineStateNeedsLogin");
      if (st === "unreachable") return t("settings.machineStateUnreachable");
      if (st === "not_installed") return t("settings.machineStateNotInstalled");
      if (st === "offline") return t("settings.machineStateOffline");
      return String(st || "").replace(/_/g, " ");
    };

    const machineTile = (icon: string, tone: string) =>
      this.sectionIcon(c, icon, tone === "done" ? "emerald" : tone === "working" ? "amber" : "blocked");
    const overridesPill = (count: number) =>
      zedPill(c, {
        label: count > 0 ? t("settings.scopeBadgeCustomCount", { count }) : t("settings.scopeBadgeCommon"),
        tone: count > 0 ? "accent" : "neutral",
        size: "xs",
      });
    const machinesBody = v_flex()
      .w_full()
      .gap(0)
      .child(
        h_flex()
          .id("set-m-row-local")
          .w_full()
          .min_h(44)
          .pl(UI.inset)
          .relative()
          .child(topRule(c))
          .items_stretch()
          .justify_between()
          .gap(10)
          .child(
            h_flex()
              .flex_1()
              .min_w(0)
              .py(6)
              .gap(10)
              .items_center()
              .child(machineTile("monitor", daemonTone))
              .child(
                v_flex()
                  .flex_1()
                  .min_w(0)
                  .gap(2)
                  .child(
                    h_flex()
                      .gap(6)
                      .items_center()
                      .flex_wrap()
                      .child(div().text_size(UI.fsControl).text_color(c.fg).child(localRowTitle))
                      .child(zedPill(c, { label: localPillLabel, tone: daemonTone, size: "xs", dot: true }))
                      .when(multiHost, (el) => el.child(overridesPill(localOvCount)))
                  )
                  .child(
                    flexTruncateText(
                      dStatus.status === "connected"
                        ? t("settings.thisComputerVersions", {
                            hc: coreVer || "?",
                            version: dStatus.serverVersion || CLIENT_RELEASE_VERSION,
                            schema: dStatus.negotiatedSchema ?? CLIENT_SCHEMA_VERSION,
                          })
                        : `hc ${coreVer || "?"} · ${daemonStatusText}`,
                      {
                        size: UI.fsSub,
                        color: dStatus.status === "incompatible" ? c.error : c.dim,
                        flex: false,
                      }
                    )
                  )
              )
          )
          .when(dStatus.status !== "connected" || (multiHost && localOvCount > 0), (el) =>
            el.child(
              flushEnd(c.popover)
                .when(dStatus.status !== "connected", (sub) =>
                  sub.child(
                    zedBtn(c, {
                      id: "set-daemon-reconnect",
                      label: t("daemon.reconnect"),
                      icon: "refresh-cw",
                      flush: true,
                      onClick: (_e, c2) => {
                        if (!isKeepLayoutActive()) {
                          this._keepLayoutRequired = true;
                          c2?.notify?.();
                          return;
                        }
                        this._scope?.spawn(async (c3, isClosed) => {
                          await reconnectDaemon();
                          if (!isClosed()) c3.notify();
                        });
                      },
                    })
                  )
                )
                .when(multiHost && localOvCount > 0, (sub) =>
                  sub.child(
                    zedBtn(c, {
                      id: "set-m-scope-reset-local",
                      label: t("settings.scopeClearAll"),
                      icon: "rotate-ccw",
                      flush: true,
                      onClick: () => this.resetScopeSettings(LOCAL_SCOPE_ID, null),
                    })
                      .border_l(1)
                      .border_color(c.popover)
                  )
                )
            )
          )
      )
      .when(remotes.length === 0, (el) =>
        el.child(div().px(12).py(10).text_size(UI.fsSub).text_color(c.dim).child(t("settings.noRemoteMachines")))
      )
      .children(
        remotes.map((m) => {
          const peer = peerByName.get(m.name);
          const peerState = m.daemonState || peer?.state || null;
          const protoMismatch = Boolean(m.protocolMismatch || peer?.protocol_mismatch);
          const notInstalled = peerState === "not_installed";
          const peerUnreachable =
            peerState === "unreachable" || peerState === "reconnecting" || peerState === "disconnected";
          const daemonVer = m.daemonVersion || peer?.daemon_version || null;
          const protoVer = m.protocolVersion ?? peer?.protocol_version ?? null;
          const errCode = m.daemonErrorCode || peer?.error_code || "incompatible";
          const isOnline =
            !protoMismatch && !notInstalled && !peerUnreachable && (m.state === "connected" || m.layout === "ready");
          const tone = machineTone(
            protoMismatch ? "mismatch" : notInstalled || peerUnreachable ? peerState : isOnline ? "connected" : m.state
          );
          const pillLabel = protoMismatch
            ? errCode
            : notInstalled
              ? t("settings.machineStateNotInstalled")
              : peerUnreachable
                ? peerState === "reconnecting"
                  ? t("settings.machineStateConnecting")
                  : t("settings.machineStateUnreachable")
                : isOnline
                  ? t("settings.online")
                  : stateLabel(m.state || "offline");
          const busy = Boolean(this.machineBusy[m.name]);
          const needsLogin = m.state === "needs_login";
          const loginCmd = `hc machine login ${m.name}`;
          const installPrompt = `Read https://raw.githubusercontent.com/isac322/herdr-keep/main/RECIPE.md and install herdr-keepd (--daemon-only) on remote machine ${m.name} (${m.target || m.name}), then verify with herdr-keepd status --json.`;
          const askRm = this.confirmRmMachine === m.name;
          const versions = daemonVer
            ? t("settings.thisComputerVersions", { hc: m.version || "?", version: daemonVer, schema: protoVer ?? "?" })
            : m.version
              ? `hc ${m.version}`
              : "";
          const ovCnt = this.countTotalOverridesCached(m.name);

          return v_flex()
            .id(`set-m-row-${m.name}`)
            .w_full()
            .relative()
            .child(topRule(c))
            .child(
              h_flex()
                .w_full()
                .min_h(44)
                .pl(UI.inset)
                .items_stretch()
                .justify_between()
                .gap(8)
                .child(
                  h_flex()
                    .py(6)
                    .flex_1()
                    .min_w(0)
                    .gap(10)
                    .items_center()
                    .child(machineTile("server", tone))
                    .child(
                      v_flex()
                        .flex_1()
                        .min_w(0)
                        .gap(2)
                        .child(
                          h_flex()
                            .gap(6)
                            .items_center()
                            .flex_wrap()
                            .child(div().text_size(UI.fsControl).text_color(c.fg).child(`@${m.name}`))
                            .child(zedPill(c, { label: pillLabel, tone, size: "xs", dot: true }))
                            .when(multiHost, (el) => el.child(overridesPill(ovCnt)))
                        )
                        .child(
                          flexTruncateText([m.target || "ssh", versions].filter(Boolean).join(" · "), {
                            size: UI.fsSub,
                            color: c.dim,
                            flex: false,
                          })
                        )
                    )
                )
                .child(
                  flushEnd(c.popover)
                    .when(multiHost && ovCnt > 0, (el) =>
                      el.child(
                        zedBtn(c, {
                          id: `set-m-scope-reset-${m.name}`,
                          label: t("settings.scopeClearAll"),
                          icon: "rotate-ccw",
                          flush: true,
                          onClick: () => this.resetScopeSettings(m.name, null),
                        })
                      )
                    )
                    .when(!askRm && !busy, (el) =>
                      el.child(
                        zedBtn(c, {
                          id: `set-m-rm-${m.name}`,
                          label: t("common.remove"),
                          flush: true,
                          onClick: (_e, cx) => {
                            this.confirmRmMachine = m.name;
                            cx.notify();
                          },
                        })
                          .border_l(1)
                          .border_color(c.popover)
                      )
                    )
                    .when(busy, (el) =>
                      el.child(
                        div()
                          .self_center()
                          .px(UI.inset)
                          .text_size(UI.fsSub)
                          .text_color(c.muted)
                          .child(t("settings.agentWorking"))
                      )
                    )
                )
            )
            .when(protoMismatch, (el) =>
              el.child(
                div()
                  .w_full()
                  .px(UI.inset)
                  .py(7)
                  .bg(c.errorSurface)
                  .text_size(UI.fsSub)
                  .text_color(c.error)
                  .child(t("daemon.peerIncompatible", { name: m.name, code: errCode }))
              )
            )
            .when(notInstalled && !protoMismatch, (el) =>
              el.child(
                h_flex()
                  .w_full()
                  .pl(UI.inset)
                  .bg(c.errorSurface)
                  .items_stretch()
                  .justify_between()
                  .gap(8)
                  .child(
                    div()
                      .flex_1()
                      .min_w(0)
                      .py(7)
                      .text_size(UI.fsSub)
                      .text_color(c.error)
                      .child(t("daemon.peerNotInstalledHint", { name: m.name }))
                  )
                  .child(
                    zedBtn(c, {
                      id: `set-m-copy-keepd-${m.name}`,
                      label: this.copiedKeepdPrompt === m.name ? t("common.copied") : t("daemon.copyInstallPrompt"),
                      size: "xs",
                      flush: true,
                      onClick: (_e, cx) => {
                        copyToClipboard(installPrompt, cx);
                        this.copiedKeepdPrompt = m.name;
                        cx.notify();
                      },
                    })
                  )
              )
            )
            .when(peerUnreachable && !protoMismatch && !notInstalled, (el) =>
              el.child(
                div()
                  .w_full()
                  .px(UI.inset)
                  .py(7)
                  .bg(c.blockedSurface)
                  .text_size(UI.fsSub)
                  .text_color(c.blocked)
                  .child(
                    t("daemon.peerDisconnectedHint", {
                      name: m.name,
                      detail: peer?.message || peer?.error_code || peerState || "unreachable",
                    })
                  )
              )
            )
            .when(needsLogin, (el) =>
              el.child(
                h_flex()
                  .w_full()
                  .pl(UI.inset)
                  .bg(c.blockedSurface)
                  .items_stretch()
                  .justify_between()
                  .gap(8)
                  .child(
                    div()
                      .flex_1()
                      .min_w(0)
                      .py(7)
                      .text_size(UI.fsSub)
                      .text_color(c.blocked)
                      .child(t("settings.loginRequired", { cmd: loginCmd }))
                  )
                  .child(
                    zedBtn(c, {
                      id: `set-m-copy-${m.name}`,
                      label: this.copiedLogin === loginCmd ? t("common.copied") : t("common.copy"),
                      size: "xs",
                      flush: true,
                      onClick: (_e, cx) => {
                        copyToClipboard(loginCmd, cx);
                        this.copiedLogin = loginCmd;
                        cx.notify();
                      },
                    })
                  )
              )
            )
            .child(
              this.animatedReveal(
                `set-m-rm-confirm-${m.name}`,
                askRm && !busy,
                zedDisclosureBody(askRm && !busy, () =>
                  h_flex()
                    .w_full()
                    .min_h(40)
                    .justify_between()
                    .items_stretch()
                    // Under the machine name, past the icon.
                    .pl(UI.inset + UI.icon + 10)
                    .child(
                      div()
                        .self_center()
                        .text_size(UI.fsSub)
                        .text_color(c.muted)
                        .child(t("settings.removeMachineConfirm", { name: m.name }))
                    )
                    .child(
                      flushEnd(c.popover)
                        .child(
                          zedBtn(c, {
                            id: `set-m-rm-cancel-${m.name}`,
                            label: t("common.cancel"),
                            flush: true,
                            onClick: (_e, cx) => {
                              this.confirmRmMachine = null;
                              cx.notify();
                            },
                          })
                        )
                        .child(
                          zedBtn(c, {
                            id: `set-m-rm-ok-${m.name}`,
                            label: t("settings.confirmRemoveMachine"),
                            flush: true,
                            variant: "dangerGhost",
                            onClick: (_e, cx) => {
                              if (!isKeepLayoutActive()) {
                                this._keepLayoutRequired = true;
                                cx.notify();
                                return;
                              }
                              this.machineBusy[m.name] = true;
                              this.confirmRmMachine = null;
                              cx.notify();
                              this._scope?.spawn(async (c2, isClosed) => {
                                await hc(["machine", "rm", m.name]).catch(() => {});
                                cleanupRemovedMachineLocalPrefs(m.name);
                                this.history.forget(m.name);
                                if (this._targetScope === m.name) {
                                  this.cancelPendingLocEdit();
                                  this._targetScope = null;
                                  this.syncLocationInputsForScope();
                                }
                                delete this.machineBusy[m.name];
                                this.machineNotice = t("settings.removedMachineNotice", { name: m.name });
                                await refreshMachinesList();
                                if (!isClosed()) c2.notify();
                              });
                            },
                          })
                        )
                    )
                ),
                { duration: 180, opacityDuration: 150 }
              )
            );
        })
      )
      .child(
        this.animatedReveal(
          "set-m-notice-reveal",
          Boolean(this.machineNotice),
          div()
            .px(12)
            .py(7)
            .text_size(UI.fsSub)
            .text_color(c.done)
            .child(this.machineNotice || ""),
          { duration: 180, opacityDuration: 150 }
        )
      );

    const machinesCard = this.section(c, {
      id: "set-card-machines",
      icon: "server",
      title: t("settings.cardMachinesTitle"),
      hint: t("settings.cardMachinesSub"),
      // Built after the rows but above them, so Tab takes it first.
      rightEl: zedFocusOrder(-1, () =>
        zedBtn(c, {
          id: "set-m-refresh",
          label: t("common.refresh"),
          flush: true,
          icon: "refresh-cw",
          onClick: () => {
            this._scope?.spawn(async (c2, isClosed) => {
              await refreshMachinesList();
              if (!isClosed()) c2.notify();
            });
          },
        })
      ),
      bodyEl: machinesBody,
      footerEl: h_flex()
        .w_full()
        .gap(8)
        .items_stretch()
        .justify_between()
        .child(
          div()
            .self_center()
            .text_size(UI.fsSub)
            .text_color(c.dim)
            .child(t("settings.hostsCount", { count: machinesUi.length }))
        )
        .child(
          zedBtn(c, {
            id: "set-m-add",
            label: t("projectHome.addMachine"),
            flush: true,
            icon: "plus",
            onClick: () => {
              safeCloseOverlay(this.liveProps().overlay);
              run("mod.open", { name: "machine-add" });
            },
          })
        ),
    });

    // Built here, where it shows: Tab follows the build order.
    const handoffCard = this.renderHandoffCard(c);

    // CLI Agents Card
    const activeInspect = machinesUi.some((m) => m.scope === this.agentInspectScope)
      ? this.agentInspectScope
      : LOCAL_SCOPE_ID;
    const inspectHealth =
      activeInspect === LOCAL_SCOPE_ID
        ? { known: true, online: dStatus.status === "connected" || checking() }
        : getMachineHealth(activeInspect);
    const offline = activeInspect !== LOCAL_SCOPE_ID && !inspectHealth.online;
    if (
      !checking() &&
      !offline &&
      !this.agentsLoaded &&
      !(this._agentProbeInFlight && this._agentProbeScope === activeInspect)
    ) {
      this._agentProbeInFlight = true;
      this._agentProbeScope = activeInspect;
      this._scope?.spawn(async (c3, isClosed) => {
        await this.refreshAgentsCheck(activeInspect);
        if (!isClosed()) c3.notify();
      });
    }
    const rawEntries =
      Array.isArray(this.agentEntries) && this.agentEntries.length > 0
        ? this.agentEntries
        : resolveMachineAgentCatalog(
            activeInspect === LOCAL_SCOPE_ID ? null : activeInspect,
            this.agentsInfo,
            Array.from(this.cliAgentSet || []),
            { reconcile: false }
          );
    const inspectMachine = activeInspect === LOCAL_SCOPE_ID ? null : activeInspect;
    const pinnedCount = rawEntries.filter((e) => e.installed && e.pinned).length;
    const gridCols = 5;
    const gridRows: ResolvedMachineAgent[][] = [];
    for (let i = 0; i < rawEntries.length; i += gridCols) gridRows.push(rawEntries.slice(i, i + gridCols));

    const selectAgentHost = (nextScope: string, c2: KeepCx | null) => {
      if (nextScope === activeInspect) return;
      const nextMachine = nextScope === LOCAL_SCOPE_ID ? null : nextScope;
      this.agentInspectScope = nextScope;
      this.agentsLoaded = false;
      this.agentsInfo = [];
      this.cliAgentSet = new Set<string>();
      this._agentPinLimitHit = false;
      this.agentMachine = nextMachine;
      this.agentEntries =
        getCachedMachineAgents(nextMachine) || resolveMachineAgentCatalog(nextMachine, [], [], { reconcile: false });
      this._agentProbeGen = (this._agentProbeGen || 0) + 1;
      this._agentProbeScope = null;
      this._scope?.spawn(async (c3, isClosed) => {
        await this.refreshAgentsCheck(nextScope);
        if (!isClosed()) c3.notify();
      });
      c2?.notify?.();
    };

    const agentHostMenu =
      machinesUi.length > 1
        ? this.renderScopeMenu(c, {
            id: "set-ag-host",
            label: t("settings.appliesTo"),
            current: activeInspect,
            all: false,
            apart: activeInspect !== this._targetScope,
            onPick: (scope, c2) => selectAgentHost(scope ?? LOCAL_SCOPE_ID, c2),
          })
        : null;

    // Tiles touch each other and the card: no lines or gaps, so the grid reads as one block.
    const agentGrid = v_flex()
      .w_full()
      .children(
        gridRows.map((rowItems, rowIdx) =>
          h_flex()
            .w_full()
            .children(
              [
                ...rowItems.map((entry) => {
                  const isReady = !offline && this.agentsLoaded && entry.installed;
                  const isPinned = isReady && entry.pinned;
                  const tileTip = offline
                    ? `${entry.name} · ${t("settings.machineStateOffline")}`
                    : !this.agentsLoaded
                      ? `${entry.name} · ${t("settings.agentChecking")}`
                      : isPinned
                        ? t("agents.pinnedBadgeTip", { name: entry.name, index: entry.pinIndex + 1 })
                        : entry.installed
                          ? t("agents.installedClickPinTip", { name: entry.name })
                          : t("agents.notInstalledTip", { name: entry.name });
                  const tileFace = v_flex()
                    .relative()
                    .flex_1()
                    .min_w(0)
                    .h(AGENT_TILE_H)
                    .px(4)
                    .gap(5)
                    .items_center()
                    .justify_center()
                    .tooltip(tileTip)
                    .when(isPinned, (el) =>
                      el.child(
                        div()
                          .absolute()
                          .top(3)
                          .right(3)
                          .px(4)
                          .bg(c.accent)
                          .text_size(UI.fsMicro)
                          .line_height(UI.metaLine)
                          .font_semibold()
                          .text_color(c.accentFg)
                          .child(String(entry.pinIndex + 1))
                      )
                    )
                    .when(isReady && !isPinned, (el) =>
                      el.child(div().absolute().top(6).right(6).size(5).rounded_full().bg(c.done))
                    )
                    .child(renderAgentIcon(entry, 20, { c, opacity: isReady ? 1 : 0.55 }))
                    .child(
                      flexTruncateText(entry.name, {
                        size: UI.fsSub,
                        weight: isPinned ? "semibold" : "medium",
                        color: isPinned ? c.accentText : isReady ? c.fg : c.dim,
                        flex: false,
                      })
                    );

                  return zedTile(c, tileFace, {
                    on: isPinned,
                    id: `set-ag-tile-${entry.id}`,
                    label: entry.name,
                    enabled: isReady,
                    cursorPointer: isReady,
                    onClick: (_e, c2) => {
                      if (!isReady) return;
                      const installed = rawEntries.filter((x) => x.installed).map((x) => x.id);
                      const res = this.history.prefs(() => toggleMachineAgentPin(inspectMachine, entry.id, installed), {
                        title: "settings.cardAgentsTitle",
                        detail: entry.name,
                      });
                      this._agentPinLimitHit = res.limitReached;
                      this.agentEntries = reconcileMachineAgentPins(inspectMachine, rawEntries);
                      c2.notify();
                    },
                  });
                }),
                ...Array.from({ length: gridCols - rowItems.length }, (_v, padIdx) =>
                  div().id(`set-ag-pad-${rowIdx}-${padIdx}`).flex_1().min_w(0).h(AGENT_TILE_H)
                ),
              ].map((cell) => h_flex().flex_1().min_w(0).child(cell))
            )
        )
      );

    const agentsBody =
      gridRows.length > 4
        ? zedScrollRegion(
            v_flex()
              .w_full()
              .h(4.5 * AGENT_TILE_H),
            "set-ag-grid-scroll",
            this.agentGridScroll,
            { trackScroll: true, bar: "fit", children: [agentGrid] }
          )
        : agentGrid;
    const statusBadge = offline
      ? zedPill(c, { label: t("settings.machineStateOffline"), tone: "neutral", size: "xs" })
      : !this.agentsLoaded
        ? zedPill(c, { label: t("settings.agentChecking"), tone: "neutral", size: "xs" })
        : zedPill(c, {
            id: "set-ag-pin-count",
            label: t("agents.pinnedCount", { count: pinnedCount, max: MAX_PINNED_AGENTS }),
            tone: this._agentPinLimitHit ? "blocked" : "accent",
            size: "xs",
            tooltip: t("agents.pinLimitTip", { max: MAX_PINNED_AGENTS }),
          });

    const agentsCard = this.section(c, {
      id: "set-card-agents",
      icon: "terminal",
      tone: "indigo",
      title: t("settings.cardAgentsTitle"),
      hint: t("settings.cardAgentsSub", {
        first: formatStroke("secondary-1"),
        last: formatStroke(`secondary-${MAX_PINNED_AGENTS}`),
      }),
      rightEl: h_flex()
        .items_stretch()
        .child(headPill(statusBadge))
        .when(agentHostMenu !== null, (el) => el.child(agentHostMenu!)),
      bodyEl: agentsBody,
    });

    const appKey = buildShortcutMap()("app.settings");
    const hostBtn = (id: string, label: string, section: Record<string, any>) =>
      zedBtn(c, {
        id,
        label,
        icon: "external-link",
        flush: true,
        onClick: () => {
          safeCloseOverlay(this.liveProps().overlay);
          run("app.settings", section);
        },
      })
        // The buttons may wrap, so each has the height of a bar.
        .h(SECTION_BAR_H)
        .border_r(1)
        .border_color(c.popover);
    const hostCard = this.section(c, {
      id: "set-host-utility-bar",
      icon: "settings",
      tone: "cyan",
      title: t("settings.cardHostTitle"),
      hint: t("settings.herdrHostDesc"),
      bodyEl: h_flex()
        .w_full()
        .flex_wrap()
        .child(hostBtn("set-host-look", t("settings.herdrLook"), { section: "appearance" }))
        .child(hostBtn("set-host-alerts", t("settings.herdrAlerts"), { section: "notifications" }))
        .child(
          hostBtn(
            "set-m-manage-native",
            appKey ? t("settings.herdrAllWithKey", { key: appKey }) : t("settings.herdrAll"),
            {}
          )
        ),
    });

    return [
      ["set-card-machines", machinesCard],
      ["set-card-handoff", handoffCard],
      ["set-card-agents", agentsCard],
      ["set-host-utility-bar", hostCard],
    ];
  }

  /** ‘머신 전환’: defaults for moving a thread to another machine, for the scope picked in its title row. */
  renderHandoffCard(c: ThemePalette): Element {
    const hoScope = this._targetScope;
    const fleet = this._rc?.fleet || getFleetSettings();
    const fleetCfg = { ...DEFAULT_SESSION_HANDOFF, ...(fleet.sessionHandoff || {}) };
    const scoped = hoScope ? this.getScopeSettingsCached(hoScope) : null;
    const hoCfg = scoped ? { ...DEFAULT_SESSION_HANDOFF, ...(scoped.sessionHandoff || {}) } : fleetCfg;
    const hasOv = Boolean(hoScope && hasScopeOverride(hoScope, "sessionHandoff"));
    const updateHo = (patch: Record<string, any>) =>
      this.updateScopeSettings(hoScope, { sessionHandoff: { ...hoCfg, ...patch } });
    const fields = Object.keys(DEFAULT_SESSION_HANDOFF) as Array<keyof typeof DEFAULT_SESSION_HANDOFF>;
    const sameField = (a: Record<string, any>, b: Record<string, any>, f: string) =>
      JSON.stringify(a[f] ?? null) === JSON.stringify(b[f] ?? null);
    // Fleet Common resets a field to its default. A machine resets it to the fleet value, and
    // drops the whole override once no field differs, so later fleet changes apply again.
    const rowMod = (field: keyof typeof DEFAULT_SESSION_HANDOFF) => {
      const base: Record<string, any> = hoScope ? fleetCfg : DEFAULT_SESSION_HANDOFF;
      const modified = !sameField(hoCfg, base, field);
      const reset = () => {
        if (!hoScope) return updateHo({ [field]: base[field] });
        const next = { ...hoCfg, [field]: base[field] };
        if (fields.every((f) => sameField(next, fleetCfg, f))) this.resetScopeSettings(hoScope, "sessionHandoff");
        else updateHo({ [field]: base[field] });
      };
      return {
        modified,
        resetAction: modified ? reset : null,
        resetTip: hoScope ? t("settings.scopeRevertToCommon") : null,
      };
    };
    // In Fleet Common, machines that keep their own settings are listed with a jump and a revert.
    // Built last, where they show: Tab follows the build order.
    const overrideRows = () =>
      this.getKeyScopeOverridesCached("sessionHandoff").map((ov) =>
        h_flex()
          .id(`set-ho-ov-${ov.scope}`)
          .w_full()
          .min_h(36)
          .pl(UI.inset)
          .gap(10)
          .items_stretch()
          .justify_between()
          .bg(c.accentSurface)
          .relative()
          .child(topRule(c))
          .child(
            h_flex()
              .flex_1()
              .min_w(0)
              .gap(8)
              .items_center()
              .child(
                zedPill(c, {
                  id: `set-ho-ov-jump-${ov.scope}`,
                  label: t("settings.scopeBadgeCustomOn", { host: ov.label }),
                  size: "xs",
                  tone: "indigo",
                  tooltip: t("settings.scopeCustomJumpTip", { host: ov.label }),
                  onClick: (_e, c2) => this.selectTargetScope(ov.scope, c2),
                })
              )
              .child(
                flexTruncateText(t("settings.handoffMachineOverrideDesc"), {
                  size: UI.fsSub,
                  color: c.dim,
                  flex: false,
                })
              )
          )
          .child(
            flushEnd(
              c.accentSurface,
              zedBtn(c, {
                id: `set-ho-ov-reset-${ov.scope}`,
                label: t("settings.scopeRevertToCommon"),
                icon: "rotate-ccw",
                size: "xs",
                flush: true,
                onClick: () => this.resetScopeSettings(ov.scope, "sessionHandoff"),
              })
            )
          )
      );
    const machineBar = hoScope
      ? h_flex()
          .id("set-ho-scope-banner")
          .w_full()
          .min_h(36)
          .pl(UI.inset)
          .gap(10)
          .items_stretch()
          .justify_between()
          .bg(hasOv ? c.accentSurface : c.popover)
          .relative()
          .child(topRule(c))
          .child(
            h_flex()
              .flex_1()
              .min_w(0)
              .items_center()
              .child(
                flexTruncateText(hasOv ? t("settings.handoffMachineOwn") : t("settings.handoffMachineInherits"), {
                  size: UI.fsSub,
                  color: c.dim,
                  flex: false,
                })
              )
          )
          .when(hasOv, (el) =>
            el.child(
              zedBtn(c, {
                id: "set-ho-scope-reset",
                label: t("settings.scopeRevertToCommon"),
                icon: "rotate-ccw",
                size: "xs",
                flush: true,
                onClick: () => this.resetScopeSettings(hoScope, "sessionHandoff"),
              })
            )
          )
      : null;
    // Code scope, agent fallback and gitignored files fold under ‘Advanced options’; they start open
    // when one of them differs, so a customised value is never out of sight.
    const advItems = (
      [
        ["settings.handoffCodeScope", "codeScope"],
        ["settings.handoffCrossAgent", "crossAgentFallback"],
        ["settings.handoffGitignoredPolicy", "gitignoredPolicy"],
      ] as const
    ).map(([key, field]) => ({ title: t(key), changed: rowMod(field).modified }));
    if (!(HO_ADV in this._open)) this._open[HO_ADV] = advItems.some((it) => it.changed);
    const advOpen = this._open[HO_ADV];
    return this.section(c, {
      id: "set-card-handoff",
      icon: "arrow-up-right",
      title: t("settings.cardHandoffTitle"),
      hint: t("settings.cardHandoffSub"),
      rightEl: this.renderScopeControl(c),
      bodyEl: v_flex()
        .w_full()
        .gap(0)
        .when(Boolean(machineBar), (el) => el.child(machineBar!))
        .child(
          this.row(
            c,
            "set-ho-mode",
            t("settings.handoffMode"),
            t("settings.handoffModeDesc"),
            zedSeg(
              c,
              "set-ho-mode",
              [
                { value: "auto", label: t("settings.handoffModeAutoShort") },
                { value: "native_only", label: t("settings.handoffModeNativeShort") },
                { value: "handoff_only", label: t("settings.handoffModeHandoffShort") },
                { value: "offline_summary", label: t("settings.handoffModeOfflineShort") },
              ],
              hoCfg.mode || "auto",
              (v) => updateHo({ mode: v })
            ),
            rowMod("mode")
          )
        )
        .child(
          this.row(
            c,
            "set-ho-disp",
            t("settings.handoffDisposition"),
            t("settings.handoffDispositionDesc"),
            zedSeg(
              c,
              "set-ho-disp",
              [
                { value: "settle_unload", label: t("settings.handoffDispSettleShort") },
                { value: "archive", label: t("settings.handoffDispArchiveShort") },
                { value: "keep_live", label: t("settings.handoffDispKeepLiveShort") },
              ],
              hoCfg.sourceDisposition || "settle_unload",
              (v) => updateHo({ sourceDisposition: v })
            ),
            rowMod("sourceDisposition")
          )
        )
        .child(
          this.cardSubhead(c, {
            id: `${HO_ADV}-toggle`,
            label: t("settings.advancedOptions"),
            count: advOpen ? null : disclosureSummary(advItems),
            bg: c.chrome,
            expanded: advOpen,
            onToggle: (c2) => {
              this._open[HO_ADV] = !advOpen;
              c2?.notify?.();
            },
          })
        )
        .child(
          zedDisclosureBody(
            advOpen,
            () =>
              this.animatedReveal(
                `${HO_ADV}-body`,
                advOpen,
                v_flex()
                  .w_full()
                  .gap(0)
                  .child(
                    this.row(
                      c,
                      "set-ho-scope",
                      t("settings.handoffCodeScope"),
                      t("settings.handoffCodeScopeDesc"),
                      zedSeg(
                        c,
                        "set-ho-scope",
                        [
                          { value: "working_tree", label: t("settings.handoffScopeWorkingTreeShort") },
                          { value: "committed_only", label: t("settings.handoffScopeCommittedShort") },
                        ],
                        hoCfg.codeScope || "working_tree",
                        (v) => updateHo({ codeScope: v })
                      ),
                      rowMod("codeScope")
                    )
                  )
                  .child(
                    this.row(
                      c,
                      "set-ho-cross-agent",
                      t("settings.handoffCrossAgent"),
                      t("settings.handoffCrossAgentDesc"),
                      rowSwitch(
                        c,
                        "set-ho-cross-agent",
                        hoCfg.crossAgentFallback !== false,
                        () => updateHo({ crossAgentFallback: !(hoCfg.crossAgentFallback !== false) }),
                        { label: t("settings.handoffCrossAgent") }
                      ),
                      rowMod("crossAgentFallback")
                    )
                  )
                  .child(
                    this.row(
                      c,
                      "set-ho-gitignored",
                      t("settings.handoffGitignoredPolicy"),
                      t("settings.handoffGitignoredDesc"),
                      zedSeg(
                        c,
                        "set-ho-gitignored",
                        [
                          { value: "prompt", label: t("settings.handoffGitignoredPromptShort") },
                          { value: "exclude", label: t("settings.handoffGitignoredExcludeShort") },
                        ],
                        hoCfg.gitignoredPolicy || "prompt",
                        (v) => updateHo({ gitignoredPolicy: v })
                      ),
                      rowMod("gitignoredPolicy")
                    )
                  )
              ),
            `${HO_ADV}-toggle`
          )
        )
        .children(hoScope ? [] : overrideRows()),
    });
  }

  /** The search field in the dialog head: ↑/↓ move through results, Enter opens, Esc clears. */
  renderHistoryButton(c: ThemePalette, direction: "undo" | "redo"): Element {
    const entry = direction === "undo" ? this.history.undoEntry : this.history.redoEntry;
    const step = HISTORY_STEP[direction];
    const key = isMacPlatform() ? step.mac : step.key;
    const label = t(step.label);
    return zedIconBtn(c, {
      id: `set-${direction}`,
      icon: step.icon,
      tip: `${entry ? `${label}: ${this.changeName(entry)}` : label} (${key})`,
      size: UI.modalBarH,
      flush: true,
      disabled: !entry,
      onClick: (_e, c2) => this.stepHistory(direction, c2),
    });
  }

  /** Cmd+Z and Shift+Cmd+Z (Ctrl, and Ctrl+Y, elsewhere). In a text field they belong to its text. */
  historyKey(nk: ReturnType<typeof normalizeKey>): "undo" | "redo" | null {
    const mac = isMacPlatform();
    if (nk.alt || (mac ? !nk.platform || nk.control : !nk.control || nk.platform)) return null;
    const step = nk.key === "z" ? (nk.shift ? "redo" : "undo") : nk.key === "y" && !mac && !nk.shift ? "redo" : null;
    if (!step) return null;
    const inputs = [this.searchInput, this.projectsDirInput, this.worktreeDirInput, this.scratchDirInput];
    return inputs.some((input) => isInputFocused(input)) ? null : step;
  }

  renderSearchField(c: ThemePalette, results: SearchEntry[], compact: boolean, cx: Context): Element {
    const label = t("settings.searchPlaceholder");
    const key = isMacPlatform() ? "⌘F" : "Ctrl+F";
    return h_flex()
      .w(compact ? 168 : 232)
      .flex_none()
      .child(
        zedSearchBar(c, {
          id: "set-search",
          h: UI.modalBarH,
          size: "compact",
          input: this.searchInput,
          label,
          placeholder: label,
          cx,
          trailing: compact || this.searchInput.value() ? null : zedKbd(c, key).pr(UI.inset),
          onClear: (c2) => {
            this.clearSearch(c2);
            this.searchInput.focus();
          },
          onKeyDown: (ev, c2) => {
            const nk = normalizeKey(ev);
            if (!nk.unmodified) return;
            if (nk.key === "escape" && this.searchInput.value()) {
              c2?.stop_propagation?.();
              this.clearSearch(c2);
              return;
            }
            if (!results.length) return;
            const step =
              nk.key === "down" || nk.key === "arrowdown" ? 1 : nk.key === "up" || nk.key === "arrowup" ? -1 : 0;
            if (step) {
              c2?.stop_propagation?.();
              this._searchSel = (this._searchSel + step + results.length) % results.length;
              this.searchScroll?.scroll_to_item?.(this._searchSel);
              c2?.notify?.();
            } else if (nk.key === "enter") {
              c2?.stop_propagation?.();
              this.openSearchResult(results[this._searchSel] || results[0], c2);
            }
          },
        }).tooltip(`${label} (${key})`)
      );
  }

  /** Where a result lives: ‘Tab › Card’. */
  searchPlace(e: SearchEntry, ms: Record<string, any>): string {
    const tabDef = SETTINGS_TABS.find((tb) => tb.id === e.tab) || SETTINGS_TABS[0];
    const parts = [t(tabDef.labelKey)];
    if (e.edge) parts.push(lcEdgeEnds(e.edge, this.lcScopeVals(ms)).join(" → "));
    else if (e.section && SEARCH_SECTION_TITLE[e.section]) parts.push(t(SEARCH_SECTION_TITLE[e.section]));
    if (e.adv) parts.push(t("settings.advancedOptions"));
    return parts.join(" › ");
  }

  /** The body while a query is typed: matches from all four tabs, or an empty state. */
  renderSearchResults(c: ThemePalette, query: string, results: SearchEntry[], compact: boolean): Element {
    const head = v_flex()
      .w_full()
      .flex_none()
      .child(
        zedSectionHead(c, {
          id: "set-search-head",
          label: t("sidebar.results"),
          count: results.length,
          trailing: !compact && results.length > 0 ? zedKbd(c, t("settings.searchKeys")) : null,
        })
      );
    if (!results.length) {
      return v_flex()
        .flex_1()
        .min_h(0)
        .w_full()
        .bg(c.well)
        .child(head)
        .child(
          zedEmpty(c, {
            id: "set-search-empty",
            title: t("settings.searchEmpty", { q: query }),
            hint: t("settings.searchEmptyHint"),
          })
        );
    }
    const ms = this.getScopeSettingsCached(this._targetScope);
    const rows = results.map((e, i) => {
      const sel = i === this._searchSel;
      const tabDef = SETTINGS_TABS.find((tb) => tb.id === e.tab) || SETTINGS_TABS[0];
      const title = t(e.title);
      const row = h_flex()
        .w_full()
        .flex_none()
        .px(12)
        .py(6)
        .gap(8)
        .items_center()
        .bg(c.popover)
        .relative()
        .when(i > 0, (el) => el.child(topRule(c)))
        .when(!sel, (el) => el.hover((sh) => sh.bg(c.hover)))
        .child(svg(I(tabDef.icon)).size(UI.icon).flex_none().text_color(c.muted))
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .gap(2)
            .child(flexTruncateText(title, { size: UI.fsControl, color: c.fg, flex: false }))
            .child(flexTruncateText(this.searchPlace(e, ms), { size: UI.fsSub, color: c.dim, flex: false }))
        )
        .child(svg(I("chevron-right")).size(UI.iconSm).flex_none().text_color(c.dim));
      return zedListRow(sel ? activeRowLook(c, row) : row, {
        id: `set-search-result-${i}`,
        label: title,
        selected: sel,
        onClick: (_e, c2) => this.openSearchResult(e, c2),
      });
    });
    return v_flex()
      .flex_1()
      .min_h(0)
      .w_full()
      .bg(c.well)
      .child(head)
      .child(
        zedScrollRegion(v_flex(), "set-search-results", this.searchScroll, {
          trackScroll: true,
          bar: "fill",
          children: [...rows, div().w_full().h(16).flex_none()],
        })
      );
  }

  render(cx: Context): Element {
    return withFrameSnapshot(() => {
      this.liveProps();
      const c = C();
      if (this._keepLayoutRequired || !isKeepLayoutActive()) {
        setQaScopeMeta(this._scope, { busy: false });
        return renderKeepLayoutRequiredDialog(c, {
          id: "settings-keep-required",
          title: t("palette.settings"),
          focusHandle: this.handle,
          onClose: () => safeCloseOverlay(this.liveProps().overlay),
        });
      }
      if (this.browsingLoc) {
        const locMeta = this.browsingLoc;
        setQaScopeMeta(this._scope, { busy: Boolean(this.browser?.loading) });
        return zedDialogFrame(c, {
          id: "keep-settings-card",
          width: 940,
          height: 640,
          captureEscape: true,
          onClose: () => {
            this.browser.commitRememberedPath();
            this.browsingLoc = null;
            this.handle.focus();
            cx.notify();
          },
          focusHandle: this.handle,
          onKeyDown: (ev, c2) => {
            const nk = normalizeKey(ev);
            if (nk.key === "escape" && nk.unmodified) {
              c2?.stop_propagation?.();
              if (this.browser.filterQuery) {
                this.browser.clearFilter(c2);
                return;
              }
              this.browser.commitRememberedPath();
              this.browsingLoc = null;
              this.handle.focus();
              (c2 || cx).notify();
            }
          },
          child: this.browser.render(
            c,
            {
              onCancel: (c2) => {
                this.browser.commitRememberedPath();
                this.browsingLoc = null;
                this.handle.focus();
                (c2 || cx).notify();
              },
              onSelect: (chosen, c2) => {
                this.browser.commitRememberedPath();
                this.browsingLoc = null;
                if (chosen) this.setLocationSetting(locMeta.key, locMeta.inputRef, chosen, c2 || cx);
                this.handle.focus();
                (c2 || cx).notify();
              },
            },
            cx
          ),
        });
      }

      this.history.settle();
      const s = getSettings();
      const cachedMachines = this.computeMachinesForScopeUi();
      const cachedHasScopeUi = cachedMachines.length > 1 || hasScopeOverride(LOCAL_SCOPE_ID);
      const fleet = getFleetSettings();
      const keyOverrides = new Map<
        string,
        Array<{ scope: string; machineName: string | null; label: string; value: any }>
      >();
      if (!this._targetScope && cachedHasScopeUi) {
        if (this._tab === "automation") {
          const batch = getKeyScopeOverridesMap(AUTOMATION_OVERRIDE_KEYS);
          for (const [k, v] of Object.entries(batch)) keyOverrides.set(k, v);
        } else if (this._tab === "storage") {
          const batch = getKeyScopeOverridesMap(STORAGE_OVERRIDE_KEYS);
          for (const [k, v] of Object.entries(batch)) keyOverrides.set(k, v);
        }
      }
      const rc: SettingsRenderCache = {
        machines: cachedMachines,
        hasScopeSwitchUi: cachedHasScopeUi,
        settings: s,
        fleet,
        allProjs: null,
        state: null,
        scopeSettings: new Map<string, ResolvedSettingsData>([
          ["__fleet__", fleet],
          [LOCAL_SCOPE_ID, s],
        ]),
        scopeTotalCounts: new Map<string, number>(),
        keyOverrides,
      };
      this._rc = rc;
      try {
        if (this._targetScope === LOCAL_SCOPE_ID && !cachedHasScopeUi) {
          this._targetScope = null;
          this.scopeOnlyOverrides = false;
        }
        this._syncPlaceholders();

        const chromeH = measuredHeight(this._chromeH, "chrome", SETTINGS_CHROME_FALLBACK_H);
        let bodyRegion: Element;
        const vp = settingsViewport();
        const compact = Boolean(vp && vp.width / hostZoom() < 800);
        // A query replaces the body with results from every tab; clearing it shows the tab again.
        const query = this.searchInput.value().trim();
        if (query && !this._searchDocs) this._searchDocs = buildSearchDocs();
        const results = query ? searchSettings(this._searchDocs!, query) : [];
        if (this._searchSel >= results.length) this._searchSel = Math.max(0, results.length - 1);
        if (query) {
          bodyRegion = this.renderSearchResults(c, query, results, compact);
        } else if (this._tab === "automation") {
          bodyRegion = this.renderLifecycleTab(c);
        } else {
          const sections =
            this._tab === "display"
              ? this.displaySections(c, s)
              : this._tab === "storage"
                ? this.storageSections(c, s, cx)
                : this.systemSections(c);
          // Cards are the scroll list's own items, so a search result can scroll one into view.
          bodyRegion = zedScrollRegion(
            v_flex().gap(SECTION_GAP),
            `set-body-scroll-${this._tab}`,
            this.tabScrolls[this._tab],
            {
              trackScroll: true,
              bar: "fill",
              // The space below belongs to the last card: as padding, the host would let a tab that fits
              // scroll by that much.
              children: sections.map(([, el], i) =>
                v_flex()
                  .w_full()
                  .when(i > 0, (x) => x.border_t(1).border_color(c.borderSubtle))
                  .when(i === sections.length - 1, (x) => x.pb(16))
                  .child(el)
              ),
            }
          );
          if (this._reveal) {
            this.revealSection(
              sections.map(([key]) => key),
              this.tabScrolls[this._tab]
            );
          }
        }
        const toastEl = this.renderToast(c);

        const anyMachineBusy = Object.values(this.machineBusy || {}).some(Boolean);
        setQaScopeMeta(this._scope, {
          busy: Boolean(anyMachineBusy || this._agentProbeInFlight || this._rc?.state?.cleanupRunning),
        });

        return zedDialogFrame(c, {
          id: "keep-settings-card",
          width: 940,
          // Set by the window alone, so nothing moves between tabs, machines or languages.
          height: this.settingsDialogH(),
          // Taller than `UI.dialogH`, the edge the other dialogs share.
          centered: true,
          captureEscape: Boolean(this.scopeMenu || this.searchInput.value()),
          onClose: () => safeCloseOverlay(this.liveProps().overlay),
          focusHandle: this.handle,
          onKeyDown: (ev, c2) => {
            const nk = normalizeKey(ev);
            // Cmd+F (Ctrl+F) jumps to the search field from anywhere in the dialog.
            if (
              nk.key === "f" &&
              !nk.alt &&
              !nk.shift &&
              (isMacPlatform() ? nk.platform && !nk.control : nk.control && !nk.platform)
            ) {
              c2?.stop_propagation?.();
              this.scopeMenu = null;
              this.searchInput.focus();
              (c2 || cx).notify();
              return;
            }
            const step = this.historyKey(nk);
            if (step) {
              c2?.stop_propagation?.();
              this.stepHistory(step, c2 || cx);
              return;
            }
            if (nk.key === "escape" && nk.unmodified) {
              if (this.scopeMenu) {
                this.scopeMenu = null;
                c2?.stop_propagation?.();
                (c2 || cx).notify();
                return;
              }
              // Esc clears a query first; the next Esc closes the dialog.
              if (this.searchInput.value()) {
                c2?.stop_propagation?.();
                this.clearSearch(c2 || cx);
                return;
              }
              safeCloseOverlay(this.liveProps().overlay);
            }
          },
          // The body starts below the measured chrome, which rounds to exactly the chrome's edge.
          child: v_flex()
            .relative()
            .size_full()
            .pt(chromeH)
            .bg(c.well)
            .overflow_hidden()
            .child(bodyRegion)
            .when(Boolean(this.scopeMenu), (el) =>
              el.child(
                zedInteractive(div().absolute().inset_0(), {
                  id: "set-scope-dd-backdrop",
                  role: "button",
                  label: t("settings.closeScopeMenu"),
                  cursorPointer: false,
                  tabStop: false,
                  stopProp: true,
                  onMouseDownLeft: (_e, c2) => {
                    this.scopeMenu = null;
                    c2.notify();
                  },
                  onClick: (_e, c2) => {
                    this.scopeMenu = null;
                    c2?.notify?.();
                  },
                })
              )
            )
            .child(
              zedFocusOrder(-2, () =>
                measureHeight(
                  v_flex().id("set-chrome").absolute().top(0).left(0).right(0).bg(c.popover),
                  this._chromeH,
                  "chrome",
                  () => Boolean(this._closed)
                )
                  .child(
                    zedDlgHead(c, {
                      icon: "settings",
                      title: t("sidebar.settings"),
                      rightEl: [
                        this.renderHistoryButton(c, "undo"),
                        this.renderHistoryButton(c, "redo"),
                        this.renderSearchField(c, results, compact, cx),
                      ],
                      onClose: () => safeCloseOverlay(this.liveProps().overlay),
                      closeId: "set-close-btn",
                    })
                  )
                  .child(
                    zedTabStrip(c, {
                      h: SETTINGS_TAB_H,
                      tabs: SETTINGS_TABS.map((item) => ({
                        value: item.id,
                        id: `set-nav-${item.id}`,
                        label: t(item.labelKey),
                        icon: compact ? null : item.icon,
                      })),
                      current: this._tab,
                      onSelect: (value, c2) => {
                        if (!isKeepLayoutActive()) {
                          this._keepLayoutRequired = true;
                          c2.notify();
                          return;
                        }
                        // Picking a tab while searching leaves the results for that tab.
                        if (this.searchInput.value()) this.searchInput.set_value("");
                        this.selectTab(value as TabDef["id"], c2);
                      },
                    })
                  )
              )
            )
            .when(Boolean(toastEl), (el) => el.child(toastEl!)),
        });
      } finally {
        this._rc = null;
      }
    }, this._scope);
  }
}

export const view = (scope: ViewScope) => new KeepSettings(scope);
