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
import { v_flex, h_flex, InputState, ScrollHandle } from "gpui-base";
import { props, home, knownAgents, pickFolder, run, hc, updates, checking } from "herdr";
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
  openConfirmDialog,
  C,
  I,
  UI,
  MAX_PINNED_AGENTS,
  getCachedMachineAgents,
  reconcileMachineAgentPins,
  resolveMachineAgentCatalog,
  toggleMachineAgentPin,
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
  isTabPendingDeletion,
  normalizeMachineKey,
  getMachineHealth,
  formatHostLabel,
  getSettings,
  getFleetSettings,
  getScopeOverrides,
  getScopeSettings,
  hasScopeOverride,
  countScopeOverrides,
  getKeyScopeOverrides,
  getKeyScopeOverridesMap,
  updateSettings as _updateSettings,
  updateScopeSettings as _updateScopeSettings,
  resetSettingKey as _resetSettingKey,
  resetScopeSettings as _resetScopeSettings,
  projectCleanupFieldPatch,
  resetRememberedLocalPrefs,
  cleanupRemovedMachineLocalPrefs,
  getState,
  unarchiveThread,
  deleteThread,
  runStorageCleanup,
  formatRelativeAge,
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
  setHerdrAppearance,
  copyToClipboard,
  zedIconBtn,
  zedBtn,
  zedInputField,
  zedInputBar,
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
  zedTab,
  zedListRow,
  zedDisclosureBody,
  zedScrollRegion,
  withAlpha,
  setQaScopeMeta,
  withFrameSnapshot,
  createViewScope,
  bindPopupEscapeKey,
  normalizeKey,
  onInputChange,
  trackInputFocus,
  isInputFocused,
  flexTruncateText,
  getActiveLocale,
  withActiveLocale,
  getLanguageSetting,
  detectSystemLocale,
  isKeepLayoutActive,
  renderKeepLayoutRequiredDialog,
  hostZoom,
  measureHeight,
  measuredHeight,
  isMacPlatform,
  safeCloseOverlay,
} from "../../src/keep_core.ts";

const updateSettings: typeof _updateSettings = (...args) => {
  if (!isKeepLayoutActive()) return undefined as any;
  return _updateSettings(...args);
};
const updateScopeSettings: typeof _updateScopeSettings = (...args) => {
  if (!isKeepLayoutActive()) return undefined as any;
  return _updateScopeSettings(...args);
};
const resetSettingKey: typeof _resetSettingKey = (...args) => {
  if (!isKeepLayoutActive()) return undefined as any;
  return _resetSettingKey(...args);
};
const resetScopeSettings: typeof _resetScopeSettings = (...args) => {
  if (!isKeepLayoutActive()) return undefined as any;
  return _resetScopeSettings(...args);
};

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
      uxSelectionStyle: "rail",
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
      uxSelectionStyle: "rail",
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

type ToneKind = "blue" | "indigo" | "cyan" | "amber" | "emerald" | "violet" | "blocked";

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

/* ---------- Thread lifecycle graph (스레드 수명주기 탭) ---------- */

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
  snz: { key: "settings.lcNodeSnoozed", sub: null, icon: "alarm-clock", tone: "indigo" },
  set: { key: "settings.lcNodeSettled", sub: null, icon: "check", tone: "emerald" },
  slp: { key: "settings.lcNodeAsleep", sub: null, icon: "moon", tone: "cyan" },
  arc: { key: "settings.lcNodeArchived", sub: "settings.lcSubArchived", icon: "archive", tone: "violet" },
  del: { key: "settings.lcNodeDeleted", sub: "settings.lcSubDeleted", icon: "trash", tone: "blocked" },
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
/** Tallest the settings dialog gets; below that it is 92% of the window, on every tab. */
const SETTINGS_DIALOG_MAX_H = 1000;
const SETTINGS_TAB_H = 30;
const SETTINGS_CHROME_FALLBACK_H = UI.dlgHeadH + SETTINGS_TAB_H + 1;

function settingsViewport() {
  const host = globalThis as { window?: { viewport_size?: () => { width: number; height: number } } };
  return host.window?.viewport_size?.();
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
    ...SIDEBAR_PRESETS.map((p) => ({
      ...d(SM, null, "", null, "aliasSidebarMode"),
      title: p.titleKey,
      desc: p.subKey,
    })),
    d(AP, "set-appearance", "appearanceTitle", "appearanceDesc", "aliasAppearance"),
    d(AP, "set-language", "languageTitle", "languageDesc", "aliasLanguage"),
    d(AP, "set-fav", "favTitle", "favDesc", "aliasFav"),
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
    st("set-card-project-rules", null, "cardProjectRulesTitle", "cardProjectRulesSub", "aliasProjectRules"),
    sy("set-card-machines", null, "cardMachinesTitle", "cardMachinesSub", "aliasMachines"),
    sy("set-card-machines", null, "addMachine", null, "aliasMachines"),
    sy(HO, null, "cardHandoffTitle", "cardHandoffSub", "aliasHandoff"),
    sy(HO, "set-ho-mode", "handoffMode", "handoffModeDesc", "aliasHandoff"),
    sy(HO, "set-ho-disp", "handoffDisposition", "handoffDispositionDesc", "aliasHandoff"),
    sy(HO, "set-ho-scope", "handoffCodeScope", "handoffCodeScopeDesc", "aliasHandoff", HO_ADV),
    sy(HO, "set-ho-cross-agent", "handoffCrossAgent", "handoffCrossAgentDesc", "aliasAgents", HO_ADV),
    sy(HO, "set-ho-gitignored", "handoffGitignoredPolicy", "handoffGitignoredDesc", "aliasHandoff", HO_ADV),
    sy("set-card-agents", null, "cardAgentsTitle", "cardAgentsSub", "aliasAgents"),
    sy("set-host-utility-bar", null, "cardHostTitle", "cardHostSub", "aliasHost"),
    sy("set-host-utility-bar", null, "herdrLook", null, "aliasHost"),
    sy("set-host-utility-bar", null, "herdrAlerts", null, "aliasHost"),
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
  _locSyncPending!: boolean;
  _locLocale!: Locale;
  _tab!: TabDef["id"];
  _targetScope!: string | null;
  agentInspectScope!: string;
  scopeOnlyOverrides!: boolean;
  machineMenuOpen!: boolean;
  _bodyWidth!: number;
  _rc!: SettingsRenderCache | null;
  agentsInfo!: Array<{ installed?: boolean } & Record<string, any>>;
  agentsLoaded!: boolean;
  _agentProbeGen!: number;
  _agentProbeInFlight!: boolean;
  _agentProbeScope!: string | null;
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
  _mkLocInput!: (key: string, placeholder: string, val?: string) => InputState;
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
  /** Lifecycle tab: the edge whose settings the detail pane shows (null = empty pane). */
  _lcSel!: LcEdgeId | null;
  /** Lifecycle tab: the edge the pointer is over (chip or line), drawn thicker. */
  _lcHot!: LcEdgeId | null;
  /** Lifecycle tab: the preset card the pointer is over, previewed on the graph. */
  _lcPeek!: string | null;
  /** Lifecycle tab: the ‘applied · undo’ toast after a preset click. */
  _lcToast!: {
    text: string;
    presetId?: string;
    changed?: number;
    scope: string | null;
    prev: Record<string, any>;
    applied: Record<string, any>;
    stamp: number;
  } | null;
  /** Lifecycle tab measurements: `top` (presets + graph + legend), `body` (area below the chrome). */
  _lcH!: Record<string, number>;
  /** Lifecycle graph probe widths (`col0..2`, `sleep`, `cleanup`), in logical px. */
  _lcTW!: Record<string, number>;
  /** One-shot enter transitions armed by `kickEnter` (true for the first frame only). */
  _enter!: Record<string, boolean>;
  lcGraphScroll!: ScrollHandle | null;
  /** System tab: the machine scope the machine-switch card edits (null = Fleet Common). */
  _hoScope!: string | null;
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

  private liveProps(fallback?: Record<string, any> | null): Record<string, any> {
    const live = props();
    if (live && typeof live === "object") {
      this._props =
        fallback && typeof fallback === "object" && fallback.overlay && !live.overlay
          ? { ...live, overlay: fallback.overlay }
          : live;
      return this._props;
    }
    if (fallback && typeof fallback === "object") {
      this._props = { ...fallback };
      return this._props;
    }
    return this._props || {};
  }

  init(_props: Record<string, any> | undefined, cx: AsyncContext): void {
    this._closed = false;
    this._rc = null;
    this._agentProbeInFlight = false;
    this._agentProbeScope = null;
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
    this._locSyncPending = false;
    this._locLocale = getActiveLocale();
    this._tab = LEGACY_TAB_MAP[p.tab || "display"] || "display";
    const rawMachine = typeof p.machine === "string" && p.machine.trim() ? p.machine.trim() : null;
    this._targetScope = rawMachine === "local" ? LOCAL_SCOPE_ID : rawMachine;
    this.agentInspectScope = rawMachine && rawMachine !== "local" ? rawMachine : LOCAL_SCOPE_ID;
    this.scopeOnlyOverrides = false;
    this.machineMenuOpen = false;
    this._bodyWidth = 900;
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

    const initMs = getScopeSettings(this._targetScope);
    const mkLocInput = (key: string, placeholder: string, val: string = initMs[key] || ""): InputState => {
      const inp = trackInputFocus(InputState.new({ value: val, placeholder }));
      const flushLocInput = (notifyCx: KeepCx | Record<string, any> | null) => {
        if (this._syncingLocInputs || this._closed) return;
        if (!isKeepLayoutActive()) {
          this.cancelPendingLocEdit(key);
          this._keepLayoutRequired = true;
          notifyCx?.notify?.();
          return;
        }
        this.cancelPendingLocEdit(key);
        updateScopeSettings(this._targetScope, { [key]: inp.value().trim() });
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
              this._pendingLocEdits.delete(key);
              if (!isKeepLayoutActive()) {
                this._keepLayoutRequired = true;
                if (!this._closed) this._scope?.notify?.();
                return;
              }
              updateScopeSettings(targetScope, { [key]: value });
              if (!this._closed) this._scope?.notify?.();
            },
            c2
          ) ?? null;
        if (cancel) {
          pendingEntry.cancel = cancel;
          this._pendingLocEdits.set(key, pendingEntry);
        } else {
          updateScopeSettings(targetScope, { [key]: value });
        }
        c2?.notify?.();
      });
      inp.on("submit", (_e, c2) => flushLocInput(c2));
      return inp;
    };

    this._mkLocInput = mkLocInput;
    this.projectsDirInput = mkLocInput("projectsBaseDir", t("settings.locProjectsPlaceholder"));
    this.worktreeDirInput = mkLocInput("worktreeBaseDir", "~/.keep-worktrees");
    this.scratchDirInput = mkLocInput("scratchBaseDir", "~/.herdr/scratch");
    this.browsingLoc = null;
    this.browser = new FolderBrowserController({ scope: this._scope });
    this.handle = cx.focus_handle();
    this._revealH = {};
    this._chromeH = {};
    this._lcSel = null;
    this._lcHot = null;
    this._lcPeek = null;
    this._lcToast = null;
    this._lcH = {};
    this._lcTW = {};
    this._enter = {};
    this.lcGraphScroll = ScrollHandle.new();
    this._hoScope = null;
    this.lcDetailScroll = ScrollHandle.new();
    this.searchInput = this.mkSearchInput();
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

  syncLocationLocale(): void {
    if (this._closed) return;
    const loc = getActiveLocale();
    if (loc === this._locLocale) return;
    const old = this.projectsDirInput;
    const prevVal = old?.value?.() ?? getScopeSettings(this._targetScope)?.projectsBaseDir ?? "";
    const wasFocused = isInputFocused(old);
    let next: InputState | null = null;
    try {
      next = this._mkLocInput("projectsBaseDir", t("settings.locProjectsPlaceholder"), prevVal);
    } catch {
      next?.release?.();
      return;
    }
    this.projectsDirInput = next;
    if (this.browsingLoc?.key === "projectsBaseDir") {
      this.browsingLoc.inputRef = next;
    }
    // The search placeholder is fixed at creation; a new field carries the query and focus over.
    const oldSearch = this.searchInput;
    const searchFocused = isInputFocused(oldSearch);
    this.searchInput = this.mkSearchInput(oldSearch.value());
    if (searchFocused) this.searchInput.focus();
    oldSearch.release();
    this._locLocale = loc;
    if (wasFocused) next.focus();
    old?.release();
  }

  mkSearchInput(value = ""): InputState {
    const inp = trackInputFocus(InputState.new({ value, placeholder: t("settings.searchPlaceholder") }));
    onInputChange(inp, (_e, c2) => {
      this.machineMenuOpen = false;
      this._searchSel = 0;
      this.searchScroll?.scroll_to_item?.(0);
      c2?.notify?.();
    });
    return inp;
  }

  /** Switch tab the way the tab bar does (the system tab refreshes machines and agents). */
  selectTab(id: TabDef["id"], c2: Context | null): void {
    this.machineMenuOpen = false;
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
   * Open a search result where the setting lives: its tab, its card (expanded) or lifecycle edge,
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
    if (e.tab === "automation") {
      if (e.edge) {
        this._lcSel = e.edge;
        this._lcHot = null;
        this.lcDetailScroll?.scroll_to_item?.(0);
        this.kickEnter("lcPane");
        if (this.lcFlowMode()) this.revealLcDetailInFlow();
      } else {
        this.tabScrolls.automation?.scroll_to_item?.(0);
      }
      this._reveal = null;
    } else {
      this._reveal = e.section || null;
    }
    this._flashCancel?.();
    this._flash = e.row || null;
    this._flashCancel = e.row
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
    // Scrolling to the last card first makes the second scroll come from below, which aligns the
    // target's top edge with the body's (scroll_to_item only scrolls as far as needed).
    handle.scroll_to_item?.(order.length - 1);
    this._scope?.spawn(async (c3, isClosed) => {
      await c3?.sleep?.(32);
      if (isClosed()) return;
      handle.scroll_to_item?.(idx);
      c3.notify();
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
      updateScopeSettings(entry.targetScope, { [key]: entry.value });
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
    this.machineMenuOpen = false;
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

  setLocationSetting(
    key: string,
    inputRef: InputState | null | undefined,
    val: string | null | undefined,
    cx: KeepCx | null = null
  ): void {
    this.cancelPendingLocEdit(key);
    const clean = String(val || "").trim();
    updateScopeSettings(this._targetScope, { [key]: clean });
    this._syncingLocInputs = true;
    inputRef?.set_value(clean);
    this._syncingLocInputs = false;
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
    this.lcDetailScroll?.release?.();
    this.lcDetailScroll = null;
    this._flashCancel?.();
    this._flashCancel = null;
    this.searchInput?.release?.();
    this.searchScroll?.release?.();
    this.searchScroll = null;
    this.lcGraphScroll?.release?.();
    this.lcGraphScroll = null;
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
      .child(svg(I(icon)).w(14).h(14).text_color(tc.fg));
  }

  bentoCard(
    c: ThemePalette,
    {
      id,
      icon,
      tone = "blue",
      title,
      subtitle,
      rightEl = null,
      bodyEl,
      footerEl = null,
      collapse = null,
    }: {
      id: string;
      icon: string;
      tone?: ToneKind;
      title: string;
      subtitle?: string;
      rightEl?: Element | null;
      bodyEl: Element;
      footerEl?: Element | null;
      /**
       * An advanced card folds to its header: `summary` replaces the subtitle while folded, and
       * `initial` is the open state the first time the card shows in this dialog.
       */
      collapse?: { summary: string; initial: boolean } | null;
    }
  ): Element {
    if (collapse && !(id in this._open)) this._open[id] = collapse.initial;
    const open = !collapse || this._open[id];
    if (collapse && !open) subtitle = collapse.summary;
    let head = h_flex()
      .w_full()
      .px(8)
      .py(6)
      .bg(c.chrome)
      .when(open, (el) => el.border_b(1).border_color(c.borderSubtle))
      .items_center()
      .justify_between()
      .gap(10);
    if (collapse) {
      head = zedDisclosureHeader(
        head.hover((sh) => sh.bg(c.hover)),
        {
          id: `${id}-toggle`,
          label: t(open ? "settings.discHide" : "settings.discShow", { name: title }),
          expanded: open,
          onToggle: (c2) => {
            this._open[id] = !open;
            c2?.notify?.();
          },
        }
      );
    }
    const body = v_flex().w_full().gap(0).child(bodyEl);
    return v_flex()
      .id(id)
      .w_full()
      .rounded(0)
      .bg(c.popover)
      .border_1()
      .border_color(c.borderSubtle)
      .overflow_hidden()
      .child(
        head
          .child(
            h_flex()
              .flex_1()
              .min_w(0)
              .gap(10)
              .items_center()
              .child(this.sectionIcon(c, icon, tone))
              .child(
                v_flex()
                  .flex_1()
                  .min_w(0)
                  .gap(2)
                  .child(flexTruncateText(title, { size: UI.fsControl, weight: "semibold", color: c.fg, flex: false }))
                  .when(Boolean(subtitle), (el) =>
                    el.child(div().text_size(UI.fsMeta).text_color(c.dim).child(subtitle!))
                  )
              )
          )
          .when(Boolean(rightEl), (el) => el.child(h_flex().flex_none().gap(6).items_center().child(rightEl!)))
          .when(Boolean(collapse), (el) =>
            el.child(
              svg(I(open ? "chevron-down" : "chevron-right"))
                .w(13)
                .h(13)
                .flex_none()
                .text_color(c.muted)
            )
          )
      )
      .child(
        collapse ? zedDisclosureBody(open, () => this.animatedReveal(`${id}-body`, open, body), `${id}-toggle`) : body
      )
      .when(Boolean(footerEl), (el) =>
        el.child(
          h_flex()
            .w_full()
            .px(14)
            .py(10)
            .bg(c.chrome)
            .border_t(1)
            .border_color(c.borderSubtle)
            .items_center()
            .justify_between()
            .gap(10)
            .child(footerEl!)
        )
      );
  }

  bentoPair(left: Element, right: Element): Element {
    if (this._bodyWidth < 700) {
      return v_flex().w_full().gap(12).child(left).child(right);
    }
    return h_flex()
      .w_full()
      .gap(12)
      .items_start()
      .child(div().flex_1().min_w(0).child(left))
      .child(div().flex_1().min_w(0).child(right));
  }

  /** 'Override' pill in a machine scope, or the 'Custom · host' jump pill in Fleet Common, for one settings key. */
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
    control: Element,
    {
      resetAction = null,
      resetTip = null,
      modified = false,
      dimOff = false,
      highlightNeeds = true,
      bg = null,
      scopeKey = null,
      stacked = false,
      extraBadges = null,
      warn = false,
    }: {
      resetAction?: ((ev: ClickEvent, cx: Context) => void) | null;
      resetTip?: string | null;
      modified?: boolean;
      dimOff?: boolean;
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
    const railColor: Color = flash
      ? c.accent
      : warn
        ? c.blocked
        : scopeHasOv
          ? c.accent
          : modified || showReset
            ? c.selRail
            : "#00000000";

    const rowBg: Color = flash ? c.selected : warn ? c.blockedSurface : scopeHasOv ? c.accentSurface : bg || c.popover;

    const effectiveOpacity =
      inMachineScope && scopeKey && !scopeHasOv && showScopeUi ? 0.8 : highlightNeeds && dimOff ? 0.68 : 1;

    const badgeItems: Element[] = [];
    const scopePill = scopeKey ? this.scopeBadge(c, scopeKey) : null;
    if (scopePill) badgeItems.push(scopePill);
    if (extraBadges) badgeItems.push(extraBadges);

    const resetSlot = div()
      .id(`${idPrefix}-reset-slot`)
      .w(24)
      .h(24)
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
              size: 24,
              iconSize: 12,
              onClick: resetAction!,
            })
          : svg(I("rotate-ccw")).w(12).h(12).text_color(c.muted)
      );

    const titleLine = h_flex()
      .w_full()
      .min_w(0)
      .gap(6)
      .items_center()
      .flex_wrap()
      .child(div().text_size(UI.fsControl).font_medium().text_color(c.fg).child(title))
      .children(badgeItems);

    const innerBody = stacked
      ? v_flex()
          .flex_1()
          .min_w(0)
          .px(8)
          .py(6)
          .gap(8)
          .child(
            h_flex()
              .w_full()
              .justify_between()
              .items_center()
              .gap(8)
              .child(
                v_flex()
                  .flex_1()
                  .min_w(0)
                  .gap(2)
                  .child(titleLine)
                  .when(Boolean(desc), (el) => el.child(div().text_size(UI.fsMeta).text_color(c.dim).child(desc!)))
              )
              .child(resetSlot)
          )
          .child(h_flex().w_full().items_center().justify_end().child(control))
      : h_flex()
          .flex_1()
          .min_w(0)
          .px(8)
          .py(6)
          .gap(12)
          .items_center()
          .justify_between()
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .gap(2)
              .child(titleLine)
              .when(Boolean(desc), (el) => el.child(div().text_size(UI.fsMeta).text_color(c.dim).child(desc!)))
          )
          .child(h_flex().flex_none().gap(6).items_center().child(resetSlot).child(control));

    return h_flex()
      .id(`${idPrefix}-row`)
      .w_full()
      .items_stretch()
      .border_b(1)
      .border_color(c.borderSubtle)
      .bg(rowBg)
      .opacity(effectiveOpacity)
      .transition("opacity", { duration: 150, easing: "ease-out" })
      .child(div().w(2).flex_none().bg(railColor))
      .child(innerBody);
  }

  hasScopeSwitchUi(): boolean {
    if (this._rc) return this._rc.hasScopeSwitchUi;
    return this.getMachinesForScopeUi().length > 1 || hasScopeOverride(LOCAL_SCOPE_ID);
  }

  renderScopeSwitcher(c: ThemePalette, compact: boolean): Element | null {
    const machines = this.getMachinesForScopeUi();
    if (!this.hasScopeSwitchUi()) return null;
    const isAll = !this._targetScope;

    if (!compact && machines.length <= 3) {
      return h_flex()
        .id("set-scope-bar")
        .flex_none()
        .h(SETTINGS_TAB_H)
        .bg(c.raised)
        .p(2)
        .gap(2)
        .items_center()
        .child(
          zedTab(
            div()
              .h_full()
              .px(10)
              .bg(isAll ? c.selected : "#00000000")
              .flex()
              .items_center()
              .justify_center()
              .text_size(UI.fsMeta)
              .font_semibold()
              .text_color(isAll ? c.fg : c.muted)
              .hover((sh) => {
                if (!isAll) sh.bg(c.hover).text_color(c.fg);
              })
              .child(t("settings.scopeAll")),
            {
              id: "set-scope-all",
              label: t("settings.scopeAll"),
              selected: isAll,
              onClick: (_e, c2) => this.selectTargetScope(null, c2),
            }
          )
        )
        .children(
          machines.map((m) => {
            const on = this._targetScope === m.scope;
            const ovCnt = this.countTotalOverridesCached(m.scope);
            const scopeTabId = `set-scope-${m.machineName || "local"}`;
            return zedTab(
              h_flex()
                .h_full()
                .px(9)
                .gap(5)
                .bg(on ? c.selected : "#00000000")
                .items_center()
                .hover((sh) => {
                  if (!on) sh.bg(c.hover);
                })
                .child(
                  div()
                    .w(5)
                    .h(5)
                    .rounded_full()
                    .bg(m.online ? c.done : c.blocked)
                )
                .child(
                  div()
                    .text_size(UI.fsMeta)
                    .font_medium()
                    .text_color(on ? c.fg : c.muted)
                    .child(m.label)
                )
                .when(ovCnt > 0, (el) =>
                  el.child(div().text_size(UI.fsMeta).font_semibold().text_color(c.indigo).child(`·${ovCnt}`))
                ),
              {
                id: scopeTabId,
                label: m.label,
                selected: on,
                onClick: (_e, c2) => this.selectTargetScope(m.scope, c2),
              }
            );
          })
        );
    }

    const curObj = machines.find((m) => m.scope === this._targetScope) || null;
    const ddLabel = curObj ? curObj.label : t("settings.scopeAll");
    return div()
      .id("set-scope-dd-wrap")
      .relative()
      .flex_none()
      .child(
        zedInteractive(
          h_flex()
            .h(SETTINGS_TAB_H)
            .px(10)
            .gap(7)
            .bg(c.raised)
            .border_1()
            .border_color(this.machineMenuOpen ? c.focusBorder : c.borderSubtle)
            .items_center()
            .hover((sh) => sh.bg(c.hover))
            .when(Boolean(curObj), (el) =>
              el.child(
                div()
                  .w(5)
                  .h(5)
                  .rounded_full()
                  .bg(curObj!.online ? c.done : c.blocked)
              )
            )
            .child(
              div()
                .max_w(compact ? 96 : 180)
                .overflow_hidden()
                .child(flexTruncateText(ddLabel, { size: UI.fsMeta, weight: "semibold", color: c.fg, flex: false }))
            )
            .when(!compact, (el) =>
              el.child(div().text_size(UI.fsMeta).text_color(c.dim).child(`(${machines.length})`))
            )
            .child(
              svg(I(this.machineMenuOpen ? "chevron-up" : "chevron-down"))
                .w(12)
                .h(12)
                .text_color(c.muted)
            ),
          {
            id: "set-scope-dd-btn",
            role: "button",
            label: ddLabel,
            meta: { expanded: this.machineMenuOpen },
            onClick: (_e, c2) => {
              this.machineMenuOpen = !this.machineMenuOpen;
              c2.notify();
            },
          }
        )
      );
  }

  renderScopeDropdownMenu(c: ThemePalette): Element | null {
    const machines = this.getMachinesForScopeUi();
    if (!this.machineMenuOpen) return null;
    const isAll = !this._targetScope;

    return div()
      .id("set-scope-dd-menu")
      .w(280)
      .bg(c.popover)
      .border_1()
      .border_color(c.floatEdge)
      .child(
        zedScrollRegion(
          v_flex()
            .max_h(260)
            .overflow_y_scrollbar()
            .child(
              zedListRow(
                h_flex()
                  .w_full()
                  .px(12)
                  .py(8)
                  .gap(8)
                  .bg(isAll ? c.selected : "#00000000")
                  .border_b(1)
                  .border_color(c.borderSubtle)
                  .items_center()
                  .justify_between()
                  .hover((sh) => {
                    if (!isAll) sh.bg(c.hover);
                  })
                  .child(
                    v_flex()
                      .flex_1()
                      .min_w(0)
                      .gap(2)
                      .child(
                        div().text_size(UI.fsControl).font_semibold().text_color(c.fg).child(t("settings.scopeAllFull"))
                      )
                      .child(div().text_size(UI.fsMeta).text_color(c.dim).child(t("settings.scopeAllHint")))
                  )
                  .when(isAll, (el) => el.child(svg(I("check")).w(13).h(13).text_color(c.accentText))),
                {
                  id: "set-scope-dd-all",
                  label: t("settings.scopeAllFull"),
                  selected: isAll,
                  onClick: (_e, c2) => this.selectTargetScope(null, c2),
                }
              )
            )
            .children(
              machines.map((m) => {
                const on = this._targetScope === m.scope;
                const ovCnt = this.countTotalOverridesCached(m.scope);
                const ddRowId = `set-scope-dd-${m.machineName || "local"}`;
                return zedListRow(
                  h_flex()
                    .w_full()
                    .px(12)
                    .py(8)
                    .gap(8)
                    .bg(on ? c.selected : "#00000000")
                    .border_b(1)
                    .border_color(c.borderSubtle)
                    .items_center()
                    .justify_between()
                    .hover((sh) => {
                      if (!on) sh.bg(c.hover);
                    })
                    .child(
                      h_flex()
                        .flex_1()
                        .min_w(0)
                        .gap(8)
                        .items_center()
                        .child(
                          div()
                            .w(6)
                            .h(6)
                            .rounded_full()
                            .bg(m.online ? c.done : c.blocked)
                        )
                        .child(
                          v_flex()
                            .flex_1()
                            .min_w(0)
                            .gap(1)
                            .child(
                              flexTruncateText(m.label, {
                                size: UI.fsControl,
                                weight: on ? "semibold" : "medium",
                                color: c.fg,
                                flex: false,
                              })
                            )
                            .child(
                              flexTruncateText(
                                ovCnt > 0
                                  ? `${m.hostLabel} · ${t("settings.scopeBadgeCustomCount", { count: ovCnt })}`
                                  : m.hostLabel,
                                { size: UI.fsMeta, color: c.dim, flex: false }
                              )
                            )
                        )
                    )
                    .when(on, (el) => el.child(svg(I("check")).w(13).h(13).text_color(c.accentText))),
                  {
                    id: ddRowId,
                    label: m.label,
                    selected: on,
                    onClick: (_e, c2) => this.selectTargetScope(m.scope, c2),
                  }
                );
              })
            ),
          "set-scope-dd-scroll",
          this.ddScroll,
          { trackScroll: true }
        )
      );
  }

  renderScopeBanner(c: ThemePalette, tabKeys: readonly string[]): Element | null {
    if (!this._targetScope) return null;
    const tabCnt = countScopeOverrides(this._targetScope, tabKeys);
    const totalCnt = this.countTotalOverridesCached(this._targetScope);
    return h_flex()
      .id("set-scope-banner")
      .w_full()
      .px(12)
      .py(9)
      .bg(c.accentSurface)
      .border_1()
      .border_color(c.accentBorder)
      .items_center()
      .justify_between()
      .gap(10)
      .flex_wrap()
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .gap(8)
          .items_center()
          .child(zedPill(c, { label: this.scopeLabel(this._targetScope), tone: "accent", size: "xs" }))
          .child(flexTruncateText(t("settings.scopeEditingBanner"), { size: UI.fsMeta, color: c.fg, flex: false }))
      )
      .child(
        h_flex()
          .flex_none()
          .gap(6)
          .items_center()
          .child(
            zedBtn(c, {
              id: "set-scope-only-ov",
              label: t("settings.scopeOverridesOnly", { count: tabCnt }),
              size: "xs",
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
                onClick: (_e, c2) => {
                  this.cancelPendingLocEdit();
                  resetScopeSettings(this._targetScope, null);
                  this.syncLocationInputsForScope();
                  c2?.notify?.();
                },
              })
            )
          )
          .child(
            zedBtn(c, {
              id: "set-scope-back-all",
              label: t("settings.scopeBackToAll"),
              size: "xs",
              onClick: (_e, c2) => this.selectTargetScope(null, c2),
            })
          )
      );
  }

  renderOfflineBanner(c: ThemePalette): Element | null {
    const m = this.targetMachine;
    if (!m) return null;
    const h = getMachineHealth(m);
    if (!h.known || h.online) return null;
    return h_flex()
      .id("set-scope-offline-notice")
      .w_full()
      .px(12)
      .py(8)
      .bg(c.blockedSurface)
      .border_1()
      .border_color(c.blockedBorder)
      .items_center()
      .justify_between()
      .gap(8)
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .gap(8)
          .items_center()
          .child(svg(I("alert-circle")).w(13).h(13).flex_none().text_color(c.blocked))
          .child(
            flexTruncateText(t("settings.scopeMachineNoticeOffline", { host: formatHostLabel(m) }), {
              size: UI.fsMeta,
              color: c.blocked,
              flex: false,
            })
          )
      )
      .child(zedPill(c, { label: t("projectHome.offline"), tone: "blocked", size: "xs" }));
  }

  getActiveSidebarPreset(s: KeepSettingsData): string | null {
    for (const p of SIDEBAR_PRESETS) {
      const ok = Object.entries(p.patch).every(([k, v]) => s[k] === v);
      if (ok) return p.id;
    }
    return null;
  }

  getActivePolicyPreset(ms: KeepSettingsData): string | null {
    const wc = ms.worktreeCleanup || DEFAULT_WORKTREE_CLEANUP;
    for (const p of POLICY_PRESETS) {
      let ok = true;
      for (const [k, v] of Object.entries(p.patch)) {
        if (k === "worktreeCleanup") {
          const pw = v as Record<string, any>;
          if (!Object.entries(pw).every(([sub, sv]) => wc[sub] === sv)) {
            ok = false;
            break;
          }
        } else if (ms[k] !== v) {
          ok = false;
          break;
        }
      }
      if (ok) return p.id;
    }
    return null;
  }

  renderMiniSidebarPreview(c: ThemePalette, id: string): Element {
    const sbBg = c.chrome;
    const termBg = c.background;
    const lineBg = c.border;
    const lineHi = c.fg;

    const dot = (color: Color, sz = 4) => div().w(sz).h(sz).rounded_full().bg(color).flex_none();
    const bar = (color: Color, wVal: any, hVal = 3) => div().h(hVal).w(wVal).bg(color).flex_none();

    let leftInner: Element[];
    if (id === "inbox") {
      leftInner = [
        v_flex()
          .w_full()
          .bg(c.accentSurface)
          .border_l(2)
          .border_color(c.accent)
          .p(3)
          .gap(2)
          .child(h_flex().gap(3).items_center().child(dot(c.blocked)).child(div().flex_1().h(3).bg(lineHi)))
          .child(h_flex().gap(3).items_center().child(dot(c.working)).child(bar(lineBg, 38))),
        div().w_full().border_t(1).border_color(c.borderSubtle),
        h_flex().px(3).py(2).gap(3).items_center().child(dot(c.done, 3)).child(bar(lineBg, 40)),
        h_flex().px(3).py(2).gap(3).bg(c.workingSurface).items_center().child(dot(c.working)).child(bar(c.working, 34)),
      ];
    } else if (id === "projects") {
      leftInner = [
        h_flex().px(2).gap(3).items_center().child(div().w(5).h(5).bg(c.accent)).child(bar(lineHi, 30)),
        v_flex()
          .ml(5)
          .bg(c.selected)
          .border_l(2)
          .border_color(c.accent)
          .p(3)
          .gap(2)
          .child(bar(lineHi, 42))
          .child(bar(lineBg, 28, 2)),
        h_flex().px(2).mt(2).gap(3).items_center().child(div().w(5).h(5).bg(c.done)).child(bar(lineHi, 26)),
        h_flex().ml(5).px(3).py(1).gap(3).items_center().child(dot(c.blocked)).child(bar(lineBg, 36)),
      ];
    } else {
      leftInner = [
        { active: true, w: 42 },
        { active: false, w: 36 },
        { active: false, w: 46 },
        { active: false, w: 30 },
      ].map((r) =>
        h_flex()
          .h(10)
          .px(3)
          .gap(3)
          .items_center()
          .bg(r.active ? c.selected : "#00000000")
          .child(dot(r.active ? c.accent : c.dim, 3))
          .child(bar(r.active ? lineHi : lineBg, r.w, 2))
      );
    }

    return v_flex()
      .w_full()
      .h(74)
      .bg(termBg)
      .border_1()
      .border_color(c.borderSubtle)
      .overflow_hidden()
      .child(
        h_flex()
          .w_full()
          .h(12)
          .px(5)
          .bg(sbBg)
          .border_b(1)
          .border_color(c.borderSubtle)
          .items_center()
          .justify_between()
          .child(h_flex().gap(2).items_center().child(dot(c.error, 3)).child(dot(c.blocked, 3)).child(dot(c.done, 3)))
          .child(bar(lineBg, 26, 2))
          .child(h_flex().gap(2).child(dot(lineBg, 3)).child(dot(lineBg, 3)))
      )
      .child(
        h_flex()
          .flex_1()
          .min_h(0)
          .w_full()
          .child(
            v_flex().w("46%").h_full().bg(sbBg).border_r(1).border_color(c.borderSubtle).p(4).gap(3).children(leftInner)
          )
          .child(
            v_flex()
              .flex_1()
              .h_full()
              .bg(termBg)
              .p(6)
              .gap(4)
              .child(h_flex().gap(3).items_center().child(div().w(4).h(4).bg(c.working)).child(bar(lineBg, 46)))
              .child(bar(lineBg, 54))
              .child(bar(lineBg, 32))
              .child(bar(c.done, 40))
          )
      );
  }

  renderMiniPolicyDiagram(c: ThemePalette, id: string): Element {
    const isSafe = id === "safe";
    const isLean = id === "lean";
    const stageNode = (iconName: string, label: string, active: boolean, activeColor: Color) =>
      v_flex()
        .flex_1()
        .min_w(0)
        .items_center()
        .gap(3)
        .child(
          div()
            .w(20)
            .h(20)
            .bg(active ? c.accentSurface : c.chrome)
            .border_1()
            .border_color(active ? c.accentBorder : c.borderSubtle)
            .flex()
            .items_center()
            .justify_center()
            .child(
              svg(I(iconName))
                .w(11)
                .h(11)
                .text_color(active ? activeColor : c.dim)
            )
        )
        .child(
          div()
            .text_size(UI.fsMeta)
            .text_color(active ? c.fg : c.dim)
            .child(label)
        );

    const arrow = (solid: boolean) =>
      div()
        .w(14)
        .border_t(1)
        .border_color(solid ? c.accentBorder : c.borderSubtle)
        .mt(-12)
        .flex_none();

    return h_flex()
      .w_full()
      .h(54)
      .px(8)
      .bg(c.background)
      .border_1()
      .border_color(c.borderSubtle)
      .items_center()
      .justify_between()
      .gap(4)
      .child(stageNode("clock", isSafe ? t("settings.presetDiagramManual") : isLean ? "3d" : "7d", !isSafe, c.indigo))
      .child(arrow(!isSafe))
      .child(stageNode("moon", isSafe ? t("settings.presetDiagramAwake") : isLean ? "3s" : "10s", !isSafe, c.sleeping))
      .child(arrow(isLean))
      .child(
        stageNode(
          "hard-drive",
          isSafe ? t("settings.presetDiagramKeep") : isLean ? "7d" : t("settings.presetDiagramSafe"),
          !isSafe,
          isLean ? c.working : c.done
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

    const sidebarModeCard = this.bentoCard(c, {
      id: "set-card-sidebar-mode",
      icon: "sidebar",
      tone: "blue",
      title: t("settings.cardSidebarModeTitle"),
      subtitle: t("settings.cardSidebarModeSub"),
      bodyEl: h_flex()
        .w_full()
        .p(12)
        .gap(10)
        .items_stretch()
        .children(
          SIDEBAR_PRESETS.map((p) => {
            const on = activeSidebarPreset === p.id;
            return zedInteractive(
              v_flex()
                .relative()
                .flex_1()
                .min_w(0)
                .p(8)
                .gap(8)
                .bg(on ? c.accentSurface : c.chrome)
                .border_1()
                .border_color(on ? c.accent : c.borderSubtle)
                .hover((sh) => {
                  if (!on) sh.bg(c.hover);
                })
                .child(this.renderMiniSidebarPreview(c, p.id))
                .child(
                  h_flex()
                    .w_full()
                    .items_center()
                    .justify_between()
                    .gap(6)
                    .child(
                      v_flex()
                        .flex_1()
                        .min_w(0)
                        .gap(1)
                        .child(
                          flexTruncateText(t(p.titleKey), {
                            size: UI.fsControl,
                            weight: "semibold",
                            color: c.fg,
                            flex: false,
                          })
                        )
                        .child(flexTruncateText(t(p.subKey), { size: UI.fsMeta, color: c.dim, flex: false }))
                    )
                    .when(on, (el) => el.child(svg(I("check")).w(13).h(13).flex_none().text_color(c.accentText)))
                ),
              {
                id: `set-preset-sidebar-${p.id}`,
                role: "button",
                label: t(p.titleKey),
                selected: on,
                onClick: (_e, c2) => {
                  updateSettings(p.patch);
                  c2.notify();
                },
              }
            );
          })
        ),
    });

    const sidebarOrgCard = this.bentoCard(c, {
      id: "set-card-sidebar-org",
      icon: "sidebar",
      tone: "blue",
      title: t("settings.cardSidebarOrgTitle"),
      subtitle: t("settings.cardSidebarOrgSub"),
      bodyEl: v_flex()
        .w_full()
        .gap(0)
        .child(
          this.row(
            c,
            "set-boring",
            t("settings.boringTitle"),
            t("settings.boringDesc"),
            zedSwitch(
              c,
              "set-boring",
              Boolean(s.boringSidebarEnabled),
              () => updateSettings({ boringSidebarEnabled: !s.boringSidebarEnabled }),
              { label: t("settings.boringTitle") }
            ),
            {
              modified: Boolean(s.boringSidebarEnabled) !== DEFAULT_SETTINGS.boringSidebarEnabled,
              highlightNeeds: hl,
              resetAction:
                Boolean(s.boringSidebarEnabled) !== DEFAULT_SETTINGS.boringSidebarEnabled
                  ? () => resetSettingKey("boringSidebarEnabled")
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
              (v) => updateSettings({ sidebarProjectGroupingMode: v })
            ),
            {
              modified: (s.sidebarProjectGroupingMode || "repository") !== DEFAULT_SETTINGS.sidebarProjectGroupingMode,
              dimOff: !projectGrouped,
              highlightNeeds: true,
              resetAction:
                (s.sidebarProjectGroupingMode || "repository") !== DEFAULT_SETTINGS.sidebarProjectGroupingMode
                  ? () => resetSettingKey("sidebarProjectGroupingMode")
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
            zedSwitch(
              c,
              "set-boring-ml",
              Boolean(s.boringSidebarMultilineRows),
              () => updateSettings({ boringSidebarMultilineRows: !s.boringSidebarMultilineRows }),
              { label: t("settings.mlTitle") }
            ),
            {
              modified: Boolean(s.boringSidebarMultilineRows) !== DEFAULT_SETTINGS.boringSidebarMultilineRows,
              dimOff: !projectGrouped,
              highlightNeeds: true,
              resetAction:
                Boolean(s.boringSidebarMultilineRows) !== DEFAULT_SETTINGS.boringSidebarMultilineRows
                  ? () => resetSettingKey("boringSidebarMultilineRows")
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
            zedSwitch(
              c,
              "set-wshelf",
              s.sidebarWorkingShelfEnabled !== false,
              () => updateSettings({ sidebarWorkingShelfEnabled: !(s.sidebarWorkingShelfEnabled !== false) }),
              { label: t("settings.wshelfTitle") }
            ),
            {
              modified: (s.sidebarWorkingShelfEnabled !== false) !== DEFAULT_SETTINGS.sidebarWorkingShelfEnabled,
              highlightNeeds: hl,
              resetAction:
                (s.sidebarWorkingShelfEnabled !== false) !== DEFAULT_SETTINGS.sidebarWorkingShelfEnabled
                  ? () => resetSettingKey("sidebarWorkingShelfEnabled")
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
              (v) => updateSettings({ sidebarThreadSortOrder: v })
            ),
            {
              modified: (s.sidebarThreadSortOrder || "updated_at") !== DEFAULT_SETTINGS.sidebarThreadSortOrder,
              highlightNeeds: hl,
              resetAction:
                (s.sidebarThreadSortOrder || "updated_at") !== DEFAULT_SETTINGS.sidebarThreadSortOrder
                  ? () => resetSettingKey("sidebarThreadSortOrder")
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
              (v) => updateSettings({ timestampFormat: v })
            ),
            {
              modified: (s.timestampFormat || "relative") !== DEFAULT_SETTINGS.timestampFormat,
              highlightNeeds: hl,
              resetAction:
                (s.timestampFormat || "relative") !== DEFAULT_SETTINGS.timestampFormat
                  ? () => resetSettingKey("timestampFormat")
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
    const visualCard = this.bentoCard(c, {
      id: "set-card-visual-density",
      icon: "eye",
      tone: "violet",
      title: t("settings.cardVisualDensityTitle"),
      subtitle: t("settings.cardVisualDensitySub"),
      collapse: foldOf([
        ["settings.attnTitle", "uxGroupAttention"],
        ["settings.hlTitle", "uxHighlightNeedsYou"],
        ["settings.selTitle", "uxSelectionStyle"],
        ["settings.cmpTitle", "uxCompactRows"],
        ["settings.cmpShelfTitle", "uxCompactShelfRows"],
        ["settings.quietTitle", "uxQuietChrome"],
      ]),
      bodyEl: v_flex()
        .w_full()
        .gap(0)
        .child(
          this.row(
            c,
            "set-ux-attn",
            t("settings.attnTitle"),
            t("settings.attnDesc"),
            zedSwitch(
              c,
              "set-ux-attn",
              Boolean(s.uxGroupAttention),
              () => updateSettings({ uxGroupAttention: !s.uxGroupAttention }),
              { label: t("settings.attnTitle") }
            ),
            {
              modified: Boolean(s.uxGroupAttention) !== DEFAULT_SETTINGS.uxGroupAttention,
              highlightNeeds: hl,
              resetAction:
                Boolean(s.uxGroupAttention) !== DEFAULT_SETTINGS.uxGroupAttention
                  ? () => resetSettingKey("uxGroupAttention")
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
            zedSwitch(
              c,
              "set-ux-hl",
              Boolean(s.uxHighlightNeedsYou),
              () => updateSettings({ uxHighlightNeedsYou: !s.uxHighlightNeedsYou }),
              { label: t("settings.hlTitle") }
            ),
            {
              modified: Boolean(s.uxHighlightNeedsYou) !== DEFAULT_SETTINGS.uxHighlightNeedsYou,
              highlightNeeds: hl,
              resetAction:
                Boolean(s.uxHighlightNeedsYou) !== DEFAULT_SETTINGS.uxHighlightNeedsYou
                  ? () => resetSettingKey("uxHighlightNeedsYou")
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
              s.uxSelectionStyle || "rail",
              (v) => updateSettings({ uxSelectionStyle: v })
            ),
            {
              modified: (s.uxSelectionStyle || "rail") !== DEFAULT_SETTINGS.uxSelectionStyle,
              highlightNeeds: hl,
              resetAction:
                (s.uxSelectionStyle || "rail") !== DEFAULT_SETTINGS.uxSelectionStyle
                  ? () => resetSettingKey("uxSelectionStyle")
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
              zedSwitch(c, id, enabled, () => updateSettings({ [key]: !enabled }), { label }),
              { modified, highlightNeeds: hl, resetAction: modified ? () => resetSettingKey(key) : null }
            );
          })
        )
        .child(
          this.row(
            c,
            "set-ux-quiet",
            t("settings.quietTitle"),
            t("settings.quietDesc"),
            zedSwitch(
              c,
              "set-ux-quiet",
              Boolean(s.uxQuietChrome),
              () => updateSettings({ uxQuietChrome: !s.uxQuietChrome }),
              { label: t("settings.quietTitle") }
            ),
            {
              modified: Boolean(s.uxQuietChrome) !== DEFAULT_SETTINGS.uxQuietChrome,
              highlightNeeds: hl,
              resetAction:
                Boolean(s.uxQuietChrome) !== DEFAULT_SETTINGS.uxQuietChrome
                  ? () => resetSettingKey("uxQuietChrome")
                  : null,
            }
          )
        ),
    });

    const appearanceCard = this.bentoCard(c, {
      id: "set-card-appearance",
      icon: "palette",
      tone: "violet",
      title: t("settings.cardAppearanceTitle"),
      subtitle: t("settings.cardAppearanceSub"),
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
                  await setHerdrAppearance(v);
                  c3.notify();
                });
              }
            ),
            {
              modified: appearance !== "system",
              highlightNeeds: hl,
              resetAction:
                appearance !== "system"
                  ? (_e, c2) => {
                      c2.spawn(async (c3) => {
                        await setHerdrAppearance("system");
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
              (v) => updateSettings({ language: v })
            ),
            {
              modified: getLanguageSetting() !== DEFAULT_SETTINGS.language,
              highlightNeeds: hl,
              resetAction:
                getLanguageSetting() !== DEFAULT_SETTINGS.language ? () => resetSettingKey("language") : null,
            }
          )
        )
        .child(
          this.row(
            c,
            "set-fav",
            t("settings.favTitle"),
            t("settings.favDesc"),
            zedSwitch(
              c,
              "set-fav",
              s.showRepoFavicons !== false,
              () => updateSettings({ showRepoFavicons: !(s.showRepoFavicons !== false) }),
              { label: t("settings.favTitle") }
            ),
            {
              modified: (s.showRepoFavicons !== false) !== DEFAULT_SETTINGS.showRepoFavicons,
              highlightNeeds: hl,
              resetAction:
                (s.showRepoFavicons !== false) !== DEFAULT_SETTINGS.showRepoFavicons
                  ? () => resetSettingKey("showRepoFavicons")
                  : null,
            }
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
                updateSettings({
                  subtabsPlacement: v === "header" || v === "overlay" ? v : "auto",
                })
            ),
            {
              modified: (s.subtabsPlacement || "auto") !== DEFAULT_SETTINGS.subtabsPlacement,
              highlightNeeds: hl,
              resetAction:
                (s.subtabsPlacement || "auto") !== DEFAULT_SETTINGS.subtabsPlacement
                  ? () => resetSettingKey("subtabsPlacement")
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
                updateSettings({
                  fileOpenMode: v === "split" ? "split" : "full",
                })
            ),
            {
              modified: (s.fileOpenMode || "full") !== DEFAULT_SETTINGS.fileOpenMode,
              highlightNeeds: hl,
              resetAction:
                (s.fileOpenMode || "full") !== DEFAULT_SETTINGS.fileOpenMode
                  ? () => resetSettingKey("fileOpenMode")
                  : null,
            }
          )
        ),
    });

    const safetyCard = this.bentoCard(c, {
      id: "set-card-terminal-safety",
      icon: "alert-triangle",
      tone: "blocked",
      title: t("settings.cardTerminalSafetyTitle"),
      subtitle: t("settings.cardTerminalSafetySub"),
      collapse: foldOf([
        ["settings.fileLinksTitle", "openFileLinksInPanel"],
        ["settings.cunpinTitle", "confirmThreadUnpin"],
        ["settings.carchTitle", "confirmThreadArchive"],
        ["settings.cdelTitle", "confirmThreadDelete"],
      ]),
      bodyEl: v_flex()
        .w_full()
        .gap(0)
        .child(
          this.row(
            c,
            "set-filelinks",
            t("settings.fileLinksTitle"),
            t("settings.fileLinksDesc", { mod: isMacPlatform() ? "Cmd" : "Ctrl" }),
            zedSwitch(
              c,
              "set-filelinks",
              s.openFileLinksInPanel !== false,
              () => updateSettings({ openFileLinksInPanel: !(s.openFileLinksInPanel !== false) }),
              { label: t("settings.fileLinksTitle") }
            ),
            {
              modified: (s.openFileLinksInPanel !== false) !== DEFAULT_SETTINGS.openFileLinksInPanel,
              highlightNeeds: hl,
              resetAction:
                (s.openFileLinksInPanel !== false) !== DEFAULT_SETTINGS.openFileLinksInPanel
                  ? () => resetSettingKey("openFileLinksInPanel")
                  : null,
            }
          )
        )
        .child(
          div()
            .px(8)
            .py(6)
            .bg(c.chrome)
            .border_b(1)
            .border_color(c.borderSubtle)
            .text_size(UI.fsMeta)
            .font_semibold()
            .text_color(c.dim)
            .child(t("settings.subheadConfirmActions"))
        )
        .child(
          this.row(
            c,
            "set-cunpin",
            t("settings.cunpinTitle"),
            t("settings.cunpinDesc"),
            zedSwitch(
              c,
              "set-cunpin",
              Boolean(s.confirmThreadUnpin),
              () => updateSettings({ confirmThreadUnpin: !s.confirmThreadUnpin }),
              { label: t("settings.cunpinTitle") }
            ),
            {
              modified: Boolean(s.confirmThreadUnpin) !== DEFAULT_SETTINGS.confirmThreadUnpin,
              highlightNeeds: hl,
              resetAction:
                Boolean(s.confirmThreadUnpin) !== DEFAULT_SETTINGS.confirmThreadUnpin
                  ? () => resetSettingKey("confirmThreadUnpin")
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
            zedSwitch(
              c,
              "set-carch",
              Boolean(s.confirmThreadArchive),
              () => updateSettings({ confirmThreadArchive: !s.confirmThreadArchive }),
              { label: t("settings.carchTitle") }
            ),
            {
              modified: Boolean(s.confirmThreadArchive) !== DEFAULT_SETTINGS.confirmThreadArchive,
              highlightNeeds: hl,
              resetAction:
                Boolean(s.confirmThreadArchive) !== DEFAULT_SETTINGS.confirmThreadArchive
                  ? () => resetSettingKey("confirmThreadArchive")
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
            zedSwitch(
              c,
              "set-cdel",
              s.confirmThreadDelete !== false,
              () => updateSettings({ confirmThreadDelete: !(s.confirmThreadDelete !== false) }),
              { label: t("settings.cdelTitle") }
            ),
            {
              modified: (s.confirmThreadDelete !== false) !== DEFAULT_SETTINGS.confirmThreadDelete,
              highlightNeeds: hl,
              resetAction:
                (s.confirmThreadDelete !== false) !== DEFAULT_SETTINGS.confirmThreadDelete
                  ? () => resetSettingKey("confirmThreadDelete")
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
              size: "xs",
              onClick: (_e, c2) => {
                resetRememberedLocalPrefs();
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
    const cards = POLICY_PRESETS.map((p) => {
      const on = active === p.id;
      const pv = lcVals(lcWithPatch(ms, p.patch), cur.snoozeCount);
      return zedInteractive(
        v_flex()
          .flex_1()
          .min_w(0)
          .p(8)
          .gap(6)
          .bg(on ? c.accentSurface : c.chrome)
          .border_1()
          .border_color(on ? c.accent : c.borderSubtle)
          .hover((sh) => {
            if (!on) sh.bg(c.hover);
          })
          .child(
            h_flex()
              .w_full()
              .h(18)
              .items_center()
              .justify_between()
              .gap(6)
              .child(flexTruncateText(t(p.titleKey), { size: UI.fsControl, weight: "semibold", color: c.fg }))
              .when(on, (el) => el.child(svg(I("check")).w(13).h(13).flex_none().text_color(c.accentText)))
          )
          .child(pillRow(p.id, pv)),
        {
          id: `set-preset-policy-${p.id}`,
          role: "toggle",
          label: t(p.titleKey),
          selected: on,
          checked: on,
          onHover: (hov, c2) => {
            const next = hov && !on ? p.id : this._lcPeek === p.id ? null : this._lcPeek;
            if (next !== this._lcPeek) {
              this._lcPeek = next;
              c2?.notify?.();
            }
          },
          onClick: (_e, c2) => this.applyLcPreset(p.id, ms, c2),
        }
      );
    });
    const custom = active === null;
    const base = custom ? this.lcNearestPreset(ms) : null;
    const customCard = zedInteractive(
      v_flex()
        .flex_1()
        .min_w(0)
        .p(8)
        .gap(6)
        .bg(custom ? c.accentSurface : c.chrome)
        .border_1()
        .border_color(custom ? c.accent : c.borderSubtle)
        .child(
          h_flex()
            .w_full()
            .h(18)
            .items_center()
            .justify_between()
            .gap(6)
            .child(flexTruncateText(t("settings.lcCustom"), { size: UI.fsControl, weight: "semibold", color: c.fg }))
            .when(custom && Boolean(base), (el) =>
              el.child(
                zedBtn(c, {
                  id: "set-preset-policy-revert",
                  label: t("settings.lcRevert"),
                  icon: "rotate-ccw",
                  size: "xs",
                  variant: "ghost",
                  onClick: (_e, c2) => this.applyLcPreset(base!, ms, c2),
                })
              )
            )
        )
        .child(
          custom
            ? pillRow("custom", cur)
            : div()
                .h(18)
                .w_full()
                .flex()
                .items_center()
                .child(flexTruncateText(t("settings.lcCustomHint"), { size: UI.fsMeta, color: c.dim }))
        ),
      {
        id: "set-preset-policy-custom",
        role: "toggle",
        label: t("settings.lcCustom"),
        selected: custom,
        checked: custom,
        enabled: false,
        cursorPointer: false,
      }
    );
    // Allow for three icons, padding and up to ten em of values per card.
    // Only the column count changes with the window or font, never the button height.
    const viewport = settingsViewport();
    const dialogWidth = Math.min(940, viewport ? (viewport.width / hostZoom() - 48) * 0.96 : 940);
    const narrow = (dialogWidth - 34 - 30) / 4 < 98 + 10 * UI.fsMeta;
    const pair = (first: Element, second: Element) => {
      const row = h_flex().gap(10).child(first).child(second);
      return narrow ? row.w_full() : row.flex_1().min_w(0);
    };
    return (narrow ? v_flex() : h_flex())
      .w_full()
      .pb(10)
      .gap(10)
      .child(pair(cards[0], cards[1]))
      .child(pair(cards[2], customCard));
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
    const changed = lcPatchDiff(ms, preset.patch).length;
    if (!changed) return;
    const prev: Record<string, any> = {};
    for (const k of Object.keys(preset.patch)) {
      prev[k] = k === "worktreeCleanup" ? { ...(ms.worktreeCleanup || DEFAULT_WORKTREE_CLEANUP) } : (ms[k] ?? null);
    }
    const scope = this._targetScope;
    updateScopeSettings(scope, preset.patch);
    const stamp = Date.now();
    this._lcPeek = null;
    this._lcToast = {
      text: "",
      presetId: preset.id,
      changed,
      scope,
      prev,
      applied: preset.patch,
      stamp,
    };
    this.kickEnter("toast");
    this._scope?.spawn(async (c3, isClosed) => {
      await c3?.sleep?.(7000);
      if (isClosed() || this._lcToast?.stamp !== stamp) return;
      this._lcToast = null;
      c3.notify();
    });
    cx?.notify?.();
  }

  /**
   * Short window (whole tab scrolls): bring the opened edge pane into view. scroll_to_item keeps
   * partly visible children put, so first scroll to the end sentinel (index 3), then, a frame
   * later, reveal the pane itself (index 2), which only moves when its top went off screen.
   */
  revealLcDetailInFlow(): void {
    const handle = this.tabScrolls?.automation;
    handle?.scroll_to_item?.(3);
    this._scope?.spawn(async (c3, isClosed) => {
      await c3?.sleep?.(32);
      if (isClosed()) return;
      handle?.scroll_to_item?.(2);
      c3.notify();
    });
  }

  /**
   * Undo a preset: restore only the values that still hold what the preset wrote, so an edit made
   * after applying it (within the toast's 7 s) is kept.
   */
  undoLcPreset(toast: { scope: string | null; prev: Record<string, any>; applied: Record<string, any> }): void {
    const now = getScopeSettings(toast.scope) as Record<string, any>;
    const patch: Record<string, any> = {};
    for (const [k, applied] of Object.entries(toast.applied)) {
      if (k === "worktreeCleanup") {
        const cur = { ...(now.worktreeCleanup || DEFAULT_WORKTREE_CLEANUP) };
        let touched = false;
        for (const [sub, v] of Object.entries(applied as Record<string, any>)) {
          if (cur[sub] === v && toast.prev.worktreeCleanup?.[sub] !== v) {
            cur[sub] = toast.prev.worktreeCleanup?.[sub];
            touched = true;
          }
        }
        if (touched) patch.worktreeCleanup = cur;
      } else if ((now[k] ?? null) === applied) {
        patch[k] = toast.prev[k];
      }
    }
    if (Object.keys(patch).length > 0) updateScopeSettings(toast.scope, patch);
  }

  /** One graph line as a native path: on = solid accent, off = dashed, manual = dotted, warn = solid red. */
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
            ? div().min_w(0).overflow_hidden().text_ellipsis().font_weight(600).child(value)
            : div().flex_none().font_weight(600).child(value)
        )
        .child(
          svg(I(id === "cleanup" ? "chevron-down" : "edit"))
            .w(11)
            .h(11)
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
                const out = [div().text_size(UI.fsControl).font_semibold().whitespace_nowrap().child(t(m.key))];
                if (m.sub) out.push(div().text_size(UI.fsMeta).whitespace_nowrap().child(t(m.sub)));
                return out;
              })
          )
      );
    const look = { bg: c.raised, fg: c.muted, sel: false };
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
      root.child(
        div()
          .absolute()
          .left(grp.x)
          .top(LC_GROUP_TOP)
          .w(grp.w)
          .h(LC_GROUP_H)
          .bg(c.background)
          .border_1()
          .border_color(c.borderSubtle)
      );
      root.child(
        div()
          .absolute()
          .left(grp.x)
          .top(0)
          .text_size(UI.fsMeta)
          .font_semibold()
          .text_color(c.dim)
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
          .bg(c.popover)
          .border_1()
          .border_color(tgt ? c.accent : c.border)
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
                div().text_size(UI.fsControl).font_semibold().text_color(c.fg).whitespace_nowrap().child(t(meta.key))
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
      root.child(centered(ch.x, ch.y, 22, Math.max(ch.maxW ?? 0, 360), chip));
    }
    return root;
  }

  /** Select (or clear) an edge: its settings open below and, if the tab scrolls as a page, come into view. */
  pickLcEdge(id: LcEdgeId, c2: Context | null): void {
    this._lcSel = this._lcSel === id ? null : id;
    this._lcHot = null;
    this.lcDetailScroll?.scroll_to_item?.(0);
    if (this._lcSel) {
      this.kickEnter("lcPane");
      if (this.lcFlowMode()) this.revealLcDetailInFlow();
    }
    c2?.notify?.();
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
    // A graph wider than the stage (long locale strings, narrow window) keeps its size and layout and
    // scrolls sideways inside its own frame. An edge that still hides part of the graph fades out, so
    // the clipped side reads as "more this way" instead of a cut-off graph.
    const sh = this.lcGraphScroll;
    const view = sh?.viewport_size?.()?.width ?? 0;
    const content = sh?.content_size?.()?.width ?? 0;
    const off = sh?.offset?.()?.x ?? 0;
    const over = view > 0 && content - view > 1;
    const fadeL = over && off > 1;
    const fadeR = over && off < content - view - 1;
    // Element backgrounds take colours only, so the fade is eight strips stepping from the stage colour
    // to clear.
    const FADE_STEPS = 8;
    const fade = (side: "left" | "right") =>
      h_flex()
        .absolute()
        .top_0()
        .bottom_0()
        .w(FADE_STEPS * 4)
        .when(side === "left", (el) => el.left_0())
        .when(side === "right", (el) => el.right_0())
        .children(
          Array.from({ length: FADE_STEPS }, (_, i) => {
            const k = side === "left" ? i : FADE_STEPS - 1 - i;
            return div()
              .w(4)
              .h_full()
              .bg(withAlpha(c.chrome, 1 - (k + 0.5) / FADE_STEPS));
          })
        );
    const stage = div()
      .relative()
      .w_full()
      .child(
        zedScrollRegion(
          div()
            .w_full()
            .flex()
            .justify_center()
            .overflow_x_scrollbar()
            .child(
              v_flex()
                .flex_none()
                .child(this.renderLcGraph(c, v, peekVals, g))
                .child(this.renderLcLegend(c, peekHint, g.W))
            ),
          "set-lc-graph-scroll",
          this.lcGraphScroll,
          // Re-read the scroll position after a wheel so the edge fades follow it.
          { trackScroll: true, onScrollWheel: (_e, c2) => c2?.notify?.() }
        )
      )
      .when(fadeL, (el) => el.child(fade("left")))
      .when(fadeR, (el) => el.child(fade("right")));
    return (
      v_flex()
        .w_full()
        .flex_none()
        .child(this.renderLcPresets(c, ms))
        .child(
          h_flex()
            .w_full()
            .pt(8)
            .gap(12)
            .items_baseline()
            .border_t(1)
            .border_color(c.borderSubtle)
            .child(div().text_size(UI.fsControl).font_semibold().text_color(c.fg).child(t("settings.lcGraphTitle")))
            .child(div().text_size(UI.fsMeta).text_color(c.dim).child(t("settings.lcGraphHint")))
        )
        // Narrow side padding: the graph is centred, and the extra room lets a locale whose chips need a
        // few px more than LC_W still fit without scrolling.
        .child(v_flex().w_full().px(2).pt(4).pb(4).mt(4).mb(8).child(stage))
    );
  }

  /** Height the dialog has on every tab: 92% of the window, at most SETTINGS_DIALOG_MAX_H. */
  settingsDialogH(): number {
    const vp = settingsViewport();
    const vh = Number(vp?.height) / hostZoom();
    return vh > 0 ? Math.min(SETTINGS_DIALOG_MAX_H, Math.floor(vh * 0.92)) : SETTINGS_DIALOG_MAX_H;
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
    return body - 10 - top - 1 < LC_DETAIL_MIN;
  }

  /**
   * Banners (machine scope, offline) open inside the body over 240 ms and push the
   * content down; they close over 150 ms. The dialog itself never changes size for them.
   */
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

  /** A preset or setting value as the panes write it: ‘7일’, ‘끔’, ‘보관’. */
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

  lcSubhead(c: ThemePalette, text: string): Element {
    return div()
      .w_full()
      .px(8)
      .py(6)
      .bg(c.chrome)
      .border_b(1)
      .border_color(c.borderSubtle)
      .text_size(UI.fsMeta)
      .font_semibold()
      .text_color(c.dim)
      .child(text);
  }

  lcInfoRow(c: ThemePalette, text: string): Element {
    return h_flex()
      .w_full()
      .px(8)
      .py(6)
      .gap(8)
      .items_start()
      .border_b(1)
      .border_color(c.borderSubtle)
      .child(svg(I("info")).w(13).h(13).mt(2).flex_none().text_color(c.muted))
      .child(div().flex_1().min_w(0).text_size(UI.fsMeta).text_color(c.muted).child(text));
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
        .px(8)
        .py(6)
        .gap(8)
        .items_center()
        .border_b(1)
        .border_color(c.borderSubtle)
        .text_size(UI.fsMeta)
        .text_color(c.muted)
        .hover((sh) => sh.bg(c.hover).text_color(c.fg))
        .child(svg(I(icon)).w(13).h(13).flex_none().text_color(c.muted))
        .child(div().flex_1().min_w(0).child(text))
        .child(svg(I("chevron-right")).w(13).h(13).flex_none().text_color(c.muted)),
      { id, role: "button", label: text, onClick }
    );
  }

  /** Protection before removal: three keep levels and ‘always remove’, which asks first. */
  renderLcProtect(c: ThemePalette, keepWhen: string, onPick: (val: string) => void, enabled: boolean): Element {
    const opt = (val: string, titleKey: string, descKey: string, danger: boolean) => {
      const on = keepWhen === val;
      const tone = danger ? c.blocked : c.accent;
      return zedInteractive(
        h_flex()
          .w_full()
          .px(8)
          .py(6)
          .gap(10)
          .items_start()
          .bg(on ? (danger ? c.blockedSurface : c.selected) : c.raised)
          .hover((sh) => {
            if (!on) sh.bg(c.hover);
          })
          .child(
            div()
              .w(2)
              .flex_none()
              .self_stretch()
              .bg(on ? tone : "#00000000")
          )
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
                  .font_semibold()
                  .text_color(danger ? c.blocked : c.fg)
                  .child(t(titleKey))
              )
              .child(div().text_size(UI.fsMeta).text_color(c.dim).child(t(descKey)))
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
      .gap(2)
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
    const showKey = (key: string): boolean =>
      !(this._targetScope && this.scopeOnlyOverrides && !hasScopeOverride(this._targetScope, key));
    const set = (patch: Record<string, any>) => updateScopeSettings(this._targetScope, patch);
    const wc = ms.worktreeCleanup || DEFAULT_WORKTREE_CLEANUP;
    const baseWc = inMachineScope ? fleet.worktreeCleanup || DEFAULT_WORKTREE_CLEANUP : DEFAULT_WORKTREE_CLEANUP;
    const wcMod = (sub: string): boolean =>
      inMachineScope ? hasScopeOverride(this._targetScope, `worktreeCleanup.${sub}`) : wc[sub] !== baseWc[sub];
    const updateWc = (patch: Record<string, any>) => set({ worktreeCleanup: { ...wc, ...patch } });
    const stepList = <T>(list: T[], cur: T, dir: number): T => {
      const i = list.indexOf(cur);
      const idx = i === -1 ? 0 : i;
      return list[Math.max(0, Math.min(list.length - 1, idx + dir))];
    };
    const days = (d: number | null, zeroNow = false) =>
      d == null ? t("settings.lcDayOff") : d === 0 && zeroNow ? t("settings.lcDayNow") : t("time.daysCount", { n: d });
    const sw = (rowId: string, title: string, on: boolean, toggle: () => void) =>
      zedSwitch(c, rowId, on, toggle, { label: title });
    const v = this.lcScopeVals(ms);
    const wcOff = !v.wcOn;
    // ‘사용자 지정’: a row whose value differs from the preset the values started from says so, and its
    // reset goes back to that preset's value rather than the app default.
    const base =
      this.getActivePolicyPreset(ms) === null ? POLICY_PRESETS.find((p) => p.id === this.lcNearestPreset(ms)) : null;
    const opts = (key: string, cur: any, extra: Record<string, any> = {}): Record<string, any> => {
      const wcKey = key.startsWith("worktreeCleanup.") ? key.slice(16) : null;
      const modified = wcKey ? wcMod(wcKey) : isScopedMod(key);
      const resetAction = modified ? () => resetScopeSettings(this._targetScope, key) : null;
      const pv = base ? lcPresetValue(base.patch as Record<string, any>, key) : undefined;
      if (base && pv !== undefined && (cur ?? null) !== pv) {
        const name = t(base.titleKey);
        const value = this.lcFormat(key, pv);
        return {
          scopeKey: key,
          ...extra,
          modified: true,
          extraBadges: zedPill(c, { label: t("settings.lcInPreset", { name, value }), tone: "neutral", size: "xs" }),
          resetAction: () => (wcKey ? updateWc({ [wcKey]: pv }) : set({ [key]: pv })),
          resetTip: t("settings.lcRevertToPreset", { name, value }),
        };
      }
      return { scopeKey: key, ...extra, modified, resetAction };
    };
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
          sw("set-as-keeppr", t("settings.lcKeepPrTitle"), v.keepPr, () =>
            set({ sidebarAutoSettleKeepPullRequests: !v.keepPr })
          ),
          opts("sidebarAutoSettleKeepPullRequests", v.keepPr, { dimOff: v.settleDays == null })
        )
      );
      if (showKey("childAwaitMode")) {
        rows.push(this.lcSubhead(c, t("settings.lcChildSub")));
        rows.push(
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
      }
    } else if (id === "sleep") {
      const graceOpts = [3, 5, 10, 30, 60, 120, 300];
      // A stored value outside the list steps from the default (10s), like the old Automation tab.
      const stepGrace = (cur: number, dir: number): number => {
        const i = graceOpts.indexOf(cur);
        const idx = i === -1 ? graceOpts.indexOf(10) : i;
        return graceOpts[Math.max(0, Math.min(graceOpts.length - 1, idx + dir))];
      };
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
            () => set({ unloadGraceSeconds: stepGrace(v.grace, 1) })
          ),
          opts("unloadGraceSeconds", v.grace, { dimOff: !v.unloadSettled && !v.unloadSnoozed })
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
          zedSeg(
            c,
            "wcmode",
            [
              { value: "custom", label: t("settings.lcOn") },
              { value: "off", label: t("settings.lcOff") },
            ],
            v.wcOn ? "custom" : "off",
            (val) => updateWc({ mode: val })
          ),
          opts("worktreeCleanup.mode", wc.mode)
        )
      );
      push("settledThreadCleanupAction", () =>
        this.row(
          c,
          "set-wc-act",
          t("settings.lcActionTitle"),
          t(
            v.action === "archive_thread"
              ? "settings.lcOutcomeArchive"
              : v.action === "worktree_only"
                ? "settings.lcOutcomeWorktree"
                : "settings.lcOutcomeDelete"
          ),
          zedSeg(
            c,
            "wcact",
            [
              { value: "archive_thread", label: t("settings.wcActArch") },
              { value: "delete_thread", label: t("settings.wcActDel") },
              { value: "worktree_only", label: t("settings.wcActWtOnly") },
            ],
            v.action,
            (val) => set({ settledThreadCleanupAction: val })
          ),
          opts("settledThreadCleanupAction", v.action, { dimOff: wcOff })
        )
      );
      rows.push(this.lcSubhead(c, t("settings.lcRunsIfAny")));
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
            () => updateWc({ worktreeSettledAfterDays: stepList(settledDayOpts, v.wcSettledDays, -1) }),
            () => updateWc({ worktreeSettledAfterDays: stepList(settledDayOpts, v.wcSettledDays, 1) }),
            WC_DAYS_STEPPER_W
          ),
          opts("worktreeCleanup.worktreeSettledAfterDays", v.wcSettledDays, { dimOff: wcOff })
        )
      );
      push("worktreeCleanup.worktreeOnMerge", () =>
        this.row(
          c,
          "set-wc-mrg",
          t("settings.lcMergedTitle"),
          t("settings.lcMergedDesc"),
          sw("set-wc-mrg", t("settings.lcMergedTitle"), v.wcOnMerge, () => updateWc({ worktreeOnMerge: !v.wcOnMerge })),
          opts("worktreeCleanup.worktreeOnMerge", v.wcOnMerge, { dimOff: wcOff })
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
          sw("set-wc-unch", t("settings.lcUnchangedTitle"), v.wcUnchanged, () =>
            updateWc({ worktreeUnchanged: !v.wcUnchanged })
          ),
          opts("worktreeCleanup.worktreeUnchanged", v.wcUnchanged, { dimOff: wcOff })
        )
      );
      rows.push(this.lcSubhead(c, t("settings.lcSkipsIf")));
      rows.push(
        this.lcLinkRow(
          c,
          "set-wc-go-protect",
          "info",
          t("settings.lcProtectLink", { value: t(LC_KEEP_LONG[v.keepWhen] || "settings.lcKeepUncommTitle") }),
          (_e, c2) => this.pickLcEdge("worktree", c2)
        )
      );
      if (v.action === "archive_thread") {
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
      push("worktreeCleanup.worktreeOnDelete", () =>
        this.row(
          c,
          "set-wc-del",
          t("settings.lcWtDeleteTitle"),
          t("settings.lcWtDeleteDesc"),
          sw("set-wc-del", t("settings.lcWtDeleteTitle"), v.wcOnDelete, () =>
            updateWc({ worktreeOnDelete: !v.wcOnDelete })
          ),
          opts("worktreeCleanup.worktreeOnDelete", v.wcOnDelete, { dimOff: wcOff })
        )
      );
      push("worktreeCleanup.worktreeOnClose", () =>
        this.row(
          c,
          "set-wc-close",
          t("settings.lcWtCloseTitle"),
          t("settings.lcWtCloseDesc"),
          sw("set-wc-close", t("settings.lcWtCloseTitle"), v.wcOnClose, () =>
            updateWc({ worktreeOnClose: !v.wcOnClose })
          ),
          opts("worktreeCleanup.worktreeOnClose", v.wcOnClose, { dimOff: wcOff })
        )
      );
      push("worktreeCleanup.worktreeKeepWhen", () => {
        const scope = this._targetScope;
        // ‘항상 지움’ never takes effect on one click: it asks first (AGENTS.md contract).
        const pick = (val: string) => {
          if (val !== "never") {
            updateWc({ worktreeKeepWhen: val });
            return;
          }
          openConfirmDialog({
            title: t("settings.lcNeverConfirmTitle"),
            message: t("settings.lcNeverConfirmMsg"),
            confirmLabel: t("settings.lcNeverConfirmYes"),
            cancelLabel: t("settings.lcNeverConfirmNo"),
            destructive: true,
            action: { type: "worktreeKeepNever", scope },
          });
        };
        return this.row(
          c,
          "set-wc-keep",
          t("settings.lcProtectTitle"),
          t("settings.lcProtectDesc"),
          this.renderLcProtect(c, v.keepWhen, pick, true),
          opts("worktreeCleanup.worktreeKeepWhen", v.keepWhen, {
            stacked: true,
            warn: v.keepWhen === "never",
            dimOff: wcOff,
          })
        );
      });
    }
    return { rows, footer };
  }

  /** The snooze times list (활성 → 미룸): one row per time, then the quick-add buttons. */
  renderLcSnoozeTimes(c: ThemePalette, ms: Record<string, any>): Element {
    const fleet = this._rc?.fleet || getFleetSettings();
    const inMachineScope = Boolean(this._targetScope);
    const snzTargetScope = inMachineScope ? this._targetScope : null;
    const snzHasOverride = inMachineScope && hasScopeOverride(this._targetScope, "snoozePresets");
    const presets: SnoozePreset[] = (inMachineScope ? ms.snoozePresets : fleet.snoozePresets) || [];
    const removePreset = (idx: number) => {
      const next = presets.filter((_: SnoozePreset, i: number) => i !== idx);
      if (next.length > 0) updateScopeSettings(snzTargetScope, { snoozePresets: next });
    };
    const addQuickPreset = (p: SnoozePreset) => {
      if (presets.length >= 8) return;
      if (presets.some((x: SnoozePreset) => sameSnoozePreset(x, p))) return;
      updateScopeSettings(snzTargetScope, { snoozePresets: [...presets, p] });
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
      .when(Boolean(scopePill), (el) => el.child(h_flex().w_full().px(14).py(6).bg(c.chrome).child(scopePill!)))
      .children(
        presets.map((p: SnoozePreset, idx: number) => {
          const item = formatSnoozePresetItem(p);
          const desc = p.kind === "after" ? `${p.minutes}m` : `${p.day} ${p.time}`;
          return h_flex()
            .w_full()
            .px(8)
            .py(6)
            .bg(idx % 2 === 1 ? c.rowAlt : "#00000000")
            .border_b(1)
            .border_color(c.borderSubtle)
            .items_center()
            .justify_between()
            .child(
              h_flex()
                .gap(8)
                .items_center()
                .child(svg(I("clock")).w(13).h(13).text_color(c.muted))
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
                size: 24,
                iconSize: 12,
                onClick: () => removePreset(idx),
              })
            );
        })
      )
      .when((quick.length > 0 && presets.length < 8) || showReset, (el) =>
        el.child(
          h_flex()
            .w_full()
            .px(8)
            .py(6)
            .flex_wrap()
            .gap(6)
            .bg(c.chrome)
            .items_center()
            .when(presets.length < 8, (row) =>
              row.children(
                quick.map(([lbl, preset]) =>
                  zedBtn(c, {
                    id: `snz-add-${preset.id}`,
                    label: lbl,
                    size: "xs",
                    onClick: () => addQuickPreset(preset),
                  })
                )
              )
            )
            .when(showReset, (row) =>
              row.child(
                zedBtn(c, {
                  id: "snz-reset",
                  label: t("common.resetToDefault"),
                  icon: "rotate-ccw",
                  size: "xs",
                  onClick: () => resetScopeSettings(snzTargetScope, "snoozePresets"),
                })
              )
            )
        )
      );
  }

  /** Last cleanup run (summary + recent entries) and the ‘지금 규칙 실행’ footer, aggregated like the old cleanup card. */
  renderLcCleanupRuns(c: ThemePalette, ms: Record<string, any>): { entries: Element | null; footer: Element } {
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
          .child(
            div()
              .px(8)
              .py(6)
              .bg(c.chrome)
              .border_b(1)
              .border_color(c.borderSubtle)
              .text_size(UI.fsMeta)
              .font_semibold()
              .text_color(c.dim)
              .child(t("settings.secLastCleanup"))
          )
          .children(
            lastRun.entries.slice(0, 8).map((en: Record<string, any>, idx: number) => {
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
                .px(14)
                .py(7)
                .bg(idx % 2 === 1 ? c.rowAlt : "#00000000")
                .justify_between()
                .gap(10)
                .text_size(UI.fsMeta)
                .child(flexTruncateText(en.title || en.tabId, { size: UI.fsMeta, color: c.fg }))
                .child(div().text_color(c.muted).flex_none().child(`${outLabel} (${en.reason})`));
            })
          )
      : null;
    const footer = h_flex()
      .w_full()
      .justify_between()
      .items_center()
      .gap(10)
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .gap(7)
          .items_center()
          .child(svg(I("info")).w(13).h(13).flex_none().text_color(c.muted))
          .child(
            flexTruncateText(
              lastRun
                ? t("settings.cleanupLastRun", {
                    age: formatRelativeAge(lastRun.finishedAt),
                    removed: lastRun.counts.removed,
                    kept: lastRun.counts.kept,
                    failed: lastRun.counts.failed,
                  })
                : t("settings.cleanupNever"),
              { size: UI.fsMeta, color: c.muted, flex: false }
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
          variant: running ? "default" : "primary",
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
            .child(svg(I("edit")).w(12).h(12).flex_none().text_color(c.dim))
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
        h_flex()
          .w_full()
          .px(8)
          .py(6)
          .gap(10)
          .items_center()
          .justify_between()
          .child(
            h_flex()
              .flex_1()
              .min_w(0)
              .gap(10)
              .items_baseline()
              .child(
                div()
                  .flex_none()
                  .text_size(UI.fsControl)
                  .font_semibold()
                  .text_color(c.fg)
                  .whitespace_nowrap()
                  .child(`${from} → ${to}`)
              )
              .child(flexTruncateText(t(LC_EDGE_Q[id]), { size: UI.fsMeta, color: c.dim }))
          )
          .child(
            zedBtn(c, {
              id: "set-lc-detail-close",
              label: t("common.close"),
              icon: "x",
              size: "xs",
              onClick: (_e, c2) => {
                this._lcSel = null;
                c2?.notify?.();
              },
            })
          )
      )
      .child(
        v_flex()
          .w_full()
          .bg(c.popover)
          .border_1()
          .border_color(c.borderSubtle)
          .overflow_hidden()
          .child(v_flex().w_full().gap(0).children(rows))
          .when(Boolean(footer), (el) =>
            el.child(
              h_flex()
                .w_full()
                .px(14)
                .py(10)
                .bg(c.chrome)
                .border_t(1)
                .border_color(c.borderSubtle)
                .items_center()
                .gap(10)
                .child(footer!)
            )
          )
      );
  }

  /** The ‘applied · undo’ toast that follows a preset click. */
  renderLcToast(c: ThemePalette): Element | null {
    const toast = this._lcToast;
    if (!toast) return null;
    return div()
      .absolute()
      .left(0)
      .right(0)
      .bottom(14)
      .flex()
      .justify_center()
      .child(
        h_flex()
          .id("set-lc-toast")
          .relative()
          .top(this._enter.toast ? 8 : 0)
          .opacity(this._enter.toast ? 0 : 1)
          .transition("opacity", { duration: 240, easing: "ease-out" })
          .transition("top", { duration: 240, easing: "ease-out" })
          .h(28)
          .pl(10)
          .gap(10)
          .items_center()
          .bg(c.popover)
          .border_1()
          .border_color(c.border)
          .text_color(c.fg)
          .text_size(UI.fsSub)
          .shadow_lg()
          .child(svg(I("check")).w(13).h(13).flex_none().text_color(c.muted))
          .child(
            div()
              .whitespace_nowrap()
              .child(
                toast.presetId
                  ? t("settings.lcApplied", {
                      name: t(POLICY_PRESETS.find((p) => p.id === toast.presetId)?.titleKey || ""),
                      n: toast.changed,
                    })
                  : toast.text
              )
          )
          .child(
            zedBtn(c, {
              id: "set-lc-toast-undo",
              label: t("common.undo"),
              variant: "default",
              flush: true,
              onClick: (_e, c2) => {
                const cur = this._lcToast;
                this._lcToast = null;
                if (cur) this.undoLcPreset(cur);
                c2?.notify?.();
              },
            })
          )
      );
  }

  /** Scope banners above the lifecycle tab, and the empty state when a machine has no lifecycle overrides. */
  renderLcBanners(c: ThemePalette): { banners: Element[]; empty: Element | null } {
    const scopeBanner = this.renderScopeBanner(c, AUTOMATION_OVERRIDE_KEYS);
    const offlineBanner = this.renderOfflineBanner(c);
    const banners = [scopeBanner, offlineBanner].filter(Boolean) as Element[];
    const tabOvCount = this._targetScope ? countScopeOverrides(this._targetScope, AUTOMATION_OVERRIDE_KEYS) : 0;
    if (!(this._targetScope && this.scopeOnlyOverrides && tabOvCount === 0)) return { banners, empty: null };
    const empty = h_flex()
      .w_full()
      .px(14)
      .py(12)
      .bg(c.popover)
      .border_1()
      .border_color(c.borderSubtle)
      .items_center()
      .justify_between()
      .gap(10)
      .child(div().text_size(UI.fsControl).text_color(c.muted).child(t("settings.scopeEmptyAutomation")))
      .child(
        zedBtn(c, {
          id: "set-scope-empty-show-all",
          label: t("settings.scopeShowAll"),
          size: "xs",
          onClick: (_e, c2) => {
            this.scopeOnlyOverrides = false;
            c2.notify();
          },
        })
      );
    return { banners, empty };
  }

  renderStorageTab(c: ThemePalette, s: KeepSettingsData, cx: Context): Element {
    return sectionsColumn(this.storageSections(c, s, cx));
  }

  /** Storage tab blocks, keyed by card id; the scope banners ride on top of the first block. */
  storageSections(c: ThemePalette, s: KeepSettingsData, cx: Context): TabSection[] {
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

    const machinesCount = this.getMachinesForScopeUi().length;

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
          .h(28)
          .p(0)
          .gap(0)
          .items_center()
          .child(
            zedInputField(c, inputRef, cx, {
              id: `${idPrefix}-input`,
              w: 196,
              hFull: true,
              px: 9,
              textSize: UI.fsControl,
            })
          )
          .child(
            zedBtn(c, {
              id: `${idPrefix}-pick`,
              label: isRemote ? t("newProject.browseRemoteBtn") : t("settings.locPickBtn"),
              size: "sm",
              flush: true,
              onClick: (_e, c2) => {
                if (!isKeepLayoutActive()) {
                  this._keepLayoutRequired = true;
                  c2?.notify?.();
                  return;
                }
                const targetMachine = this.targetMachine;
                const clickedScope = this._targetScope;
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
          modified: isMod,
          highlightNeeds: hl,
          resetAction: isMod
            ? (_e, c2) => {
                this.cancelPendingLocEdit(key);
                if (inMachineScope) {
                  resetScopeSettings(this._targetScope, key);
                } else {
                  resetScopeSettings(null, key);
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
            updateScopeSettings(this._targetScope, { gitAutoFetchMinutes: Number(v) })
          ),
          {
            scopeKey: "gitAutoFetchMinutes",
            modified: fetchModified,
            dimOff: fetchMinutes === 0,
            highlightNeeds: hl,
            resetAction: fetchModified ? () => resetScopeSettings(this._targetScope, "gitAutoFetchMinutes") : null,
          }
        )
      );
    }

    const pathsCard =
      pathsRows.length > 0
        ? this.bentoCard(c, {
            id: "set-card-paths-git",
            icon: "folder-open",
            tone: "blue",
            title: t("settings.cardPathsGitTitle"),
            subtitle: t("settings.cardPathsGitSub"),
            bodyEl: v_flex().w_full().gap(0).children(pathsRows),
          })
        : null;

    // Unified Project Exceptions Card (Cleanup + Fetch)
    const projScope =
      this._targetScope === null ? null : this._targetScope === LOCAL_SCOPE_ID ? null : this._targetScope;
    const allProjs = this.getAllProjectsCached(this._rc?.state || getState());
    const projList: Array<{
      scope: string;
      machineLabel: string;
      ovKey: string;
      name: string;
      folder: string;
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
      projList.push({
        scope: prScope,
        machineLabel: pr.machine ? `@${pr.machine}` : t("common.thisComputer"),
        ovKey,
        name: pr.name || ovKey,
        folder: pr.folder,
        color: pr.color || null,
        faviconPath: pr.faviconPath || null,
        faviconMachine: pr.machine || null,
        icon: pr.icon || null,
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
    const ruleGroup = (label: string, control: Element) =>
      v_flex()
        .flex_none()
        .gap(4)
        .child(div().text_size(UI.fsMeta).font_medium().text_color(c.muted).child(label))
        .child(control);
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

    const projCard = this.bentoCard(c, {
      id: "set-card-project-rules",
      icon: "folder",
      tone: "violet",
      title: t("settings.cardProjectRulesTitle"),
      subtitle: t("settings.cardProjectRulesSub"),
      rightEl:
        customProjCount > 0
          ? zedPill(c, {
              label: t("settings.scopeBadgeCustomCount", { count: customProjCount }),
              tone: "accent",
              size: "xs",
            })
          : null,
      bodyEl:
        projList.length === 0
          ? div().px(14).py(12).text_size(UI.fsControl).text_color(c.dim).child(t("settings.pcEmpty"))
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

                  const setPcRule = (nextRule: Record<string, any> | null) =>
                    updateScopeSettings(proj.scope, { projectCleanupOverrides: { [proj.ovKey]: nextRule } });
                  const patchPc = (patch: Record<string, any>) => setPcRule(projectCleanupFieldPatch(patch));
                  const setPfRule = (nextRule: { mode: "off" } | { mode: "custom"; minutes: number } | null) =>
                    updateScopeSettings(proj.scope, { projectGitAutoFetchOverrides: { [proj.ovKey]: nextRule } });
                  const setPhoRule = (nextRule: Record<string, any> | null) =>
                    updateScopeSettings(proj.scope, { projectHandoffOverrides: { [proj.ovKey]: nextRule } });
                  const patchPho = (patch: Record<string, any>) =>
                    setPhoRule({ ...(rawHo && typeof rawHo === "object" ? rawHo : {}), ...patch });

                  return v_flex()
                    .id(`pc-proj-${idx}`)
                    .w_full()
                    .border_b(1)
                    .border_color(c.borderSubtle)
                    .child(
                      h_flex()
                        .w_full()
                        .px(8)
                        .py(6)
                        .gap(10)
                        .items_center()
                        .justify_between()
                        .flex_wrap()
                        .child(
                          h_flex()
                            .flex_1()
                            .min_w(180)
                            .gap(10)
                            .items_center()
                            .child(
                              renderProjectIcon(proj.name, {
                                size: 22,
                                c,
                                color: proj.color || null,
                                faviconPath: proj.faviconPath || null,
                                faviconMachine: proj.faviconMachine || null,
                                icon: proj.icon || null,
                                seed: proj.folder,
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
                                    .child(
                                      div().text_size(UI.fsControl).font_semibold().text_color(c.fg).child(proj.name)
                                    )
                                    .when(!this._targetScope && machinesCount > 1, (el) =>
                                      el.child(zedPill(c, { label: proj.machineLabel, tone: "neutral", size: "xs" }))
                                    )
                                    .when(isNever, (el) =>
                                      el.child(zedPill(c, { label: projWarnNeverLabel, tone: "error", size: "xs" }))
                                    )
                                )
                                .child(flexTruncateText(proj.folder, { size: UI.fsMeta, color: c.dim, flex: false }))
                            )
                        )
                        .child(
                          h_flex()
                            .min_w(0)
                            .max_w_full()
                            .gap(12)
                            .items_end()
                            .flex_wrap()
                            .child(
                              ruleGroup(
                                t("settings.pcCleanup"),
                                zedSeg(c, `pcmode-${idx}`, ruleModeOpts, cMode, (v) => {
                                  if (v === "inherit") setPcRule(null);
                                  else if (v === "off") setPcRule({ mode: "off" });
                                  else {
                                    const safeKeep =
                                      pWc.worktreeKeepWhen === "never" ? "uncommitted-changes" : pWc.worktreeKeepWhen;
                                    setPcRule({
                                      ...OFF_WORKTREE_CLEANUP_DEFAULTS,
                                      ...pWc,
                                      mode: "custom",
                                      worktreeKeepWhen: safeKeep,
                                    });
                                  }
                                })
                              )
                            )
                            .child(
                              ruleGroup(
                                t("settings.gitAutoFetchTitle"),
                                zedSeg(c, `pc-fetch-mode-${idx}`, ruleModeOpts, fMode, (v) => {
                                  if (v === "inherit") setPfRule(null);
                                  else if (v === "off") setPfRule({ mode: "off" });
                                  else setPfRule({ mode: "custom", minutes: fMin });
                                })
                              )
                            )
                            .child(
                              ruleGroup(
                                t("settings.pcHandoffLabel"),
                                zedSeg(c, `pc-handoff-mode-${idx}`, hoProjModeOpts, hoProjMode, (v) => {
                                  if (v === "inherit") setPhoRule(null);
                                  else setPhoRule({ ...DEFAULT_SESSION_HANDOFF, ...(pMs.sessionHandoff || {}) });
                                })
                              )
                            )
                            .when(cMode !== "inherit" || fMode !== "inherit" || hoProjMode !== "inherit", (el) =>
                              el.child(
                                zedIconBtn(c, {
                                  id: `pc-reset-${idx}`,
                                  icon: "rotate-ccw",
                                  tip: projResetTip,
                                  size: 26,
                                  iconSize: 12,
                                  onClick: () => {
                                    setPcRule(null);
                                    setPfRule(null);
                                    setPhoRule(null);
                                  },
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
                          ? v_flex()
                              .w_full()
                              .bg(c.chrome)
                              .pl(12)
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
                                        size: "xs",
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
                                  { warn: isNever }
                                )
                              )
                              .child(
                                this.row(
                                  c,
                                  `pc-stld-${idx}`,
                                  t("settings.wcStldTitle"),
                                  null,
                                  zedStepper(
                                    c,
                                    `pc-stld-${idx}`,
                                    effC.worktreeSettledAfterDays == null
                                      ? t("common.off")
                                      : effC.worktreeSettledAfterDays === 0
                                        ? t("time.zeroDaysNow")
                                        : t("time.daysCount", { n: effC.worktreeSettledAfterDays }),
                                    () =>
                                      patchPc({
                                        worktreeSettledAfterDays: stepList(
                                          settledDayOpts,
                                          effC.worktreeSettledAfterDays,
                                          -1
                                        ),
                                      }),
                                    () =>
                                      patchPc({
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
                                this.row(
                                  c,
                                  `pc-del-${idx}`,
                                  t("settings.wcDelTitle"),
                                  null,
                                  zedSwitch(
                                    c,
                                    `pc-del-${idx}`,
                                    Boolean(effC.worktreeOnDelete),
                                    () => patchPc({ worktreeOnDelete: !effC.worktreeOnDelete }),
                                    { label: `${proj.name}: ${t("settings.wcDelTitle")}` }
                                  )
                                )
                              )
                              .child(
                                this.row(
                                  c,
                                  `pc-close-${idx}`,
                                  t("settings.wcCloseTitle"),
                                  null,
                                  zedSwitch(
                                    c,
                                    `pc-close-${idx}`,
                                    Boolean(effC.worktreeOnClose),
                                    () => patchPc({ worktreeOnClose: !effC.worktreeOnClose }),
                                    { label: `${proj.name}: ${t("settings.wcCloseTitle")}` }
                                  )
                                )
                              )
                              .child(
                                this.row(
                                  c,
                                  `pc-mrg-${idx}`,
                                  t("settings.wcMrgTitle"),
                                  null,
                                  zedSwitch(
                                    c,
                                    `pc-mrg-${idx}`,
                                    Boolean(effC.worktreeOnMerge),
                                    () => patchPc({ worktreeOnMerge: !effC.worktreeOnMerge }),
                                    { label: `${proj.name}: ${t("settings.wcMrgTitle")}` }
                                  )
                                )
                              )
                              .child(
                                this.row(
                                  c,
                                  `pc-unch-${idx}`,
                                  t("settings.wcUnchTitle"),
                                  null,
                                  zedSwitch(
                                    c,
                                    `pc-unch-${idx}`,
                                    Boolean(effC.worktreeUnchanged),
                                    () => patchPc({ worktreeUnchanged: !effC.worktreeUnchanged }),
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
                          ? this.row(
                              c,
                              `pc-fetch-interval-${idx}`,
                              t("settings.pcFetchInterval"),
                              null,
                              zedSeg(
                                c,
                                `pc-fetch-interval-${idx}`,
                                fetchIntervalOptions(fMin, false),
                                String(fMin),
                                (v) => setPfRule({ mode: "custom", minutes: Number(v) })
                              ),
                              { bg: c.chrome }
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
                          ? v_flex()
                              .w_full()
                              .bg(c.chrome)
                              .pl(12)
                              .child(
                                this.row(
                                  c,
                                  `pc-ho-mode-${idx}`,
                                  `${t("settings.pcHandoffLabel")} · ${t("settings.handoffMode")}`,
                                  null,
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
                                  ),
                                  { bg: c.chrome }
                                )
                              )
                              .child(
                                this.row(
                                  c,
                                  `pc-ho-disp-${idx}`,
                                  `${t("settings.pcHandoffLabel")} · ${t("settings.handoffDisposition")}`,
                                  null,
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
                                  ),
                                  { bg: c.chrome }
                                )
                              )
                          : div(),
                        { duration: 200, opacityDuration: 150 }
                      )
                    );
                })
              ),
    });

    const storageBanners = [scopeBanner, offlineBanner].filter(Boolean) as Element[];
    const sections: TabSection[] = [];

    if (!pathsCard && this._targetScope && this.scopeOnlyOverrides) {
      sections.push([
        "set-card-paths-git",
        h_flex()
          .w_full()
          .px(14)
          .py(12)
          .bg(c.popover)
          .border_1()
          .border_color(c.borderSubtle)
          .items_center()
          .justify_between()
          .gap(10)
          .child(div().text_size(UI.fsControl).text_color(c.muted).child(t("settings.scopeEmptyStorage")))
          .child(
            zedBtn(c, {
              id: "set-scope-empty-show-all",
              label: t("settings.scopeShowAll"),
              size: "xs",
              onClick: (_e, c2) => {
                this.scopeOnlyOverrides = false;
                c2.notify();
              },
            })
          ),
      ]);
    } else if (pathsCard) {
      sections.push(["set-card-paths-git", pathsCard]);
    }

    if (!this._targetScope || !this.scopeOnlyOverrides) sections.push(["set-card-project-rules", projCard]);
    // The banners slide in inside the first block, so no column gap opens above them while empty.
    const banners = this.bannerReveal("set-st-banners", storageBanners);
    if (sections.length) sections[0] = [sections[0][0], v_flex().w_full().child(banners).child(sections[0][1])];
    else sections.push(["set-st-banners", banners]);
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
    const daemonTone =
      dStatus.status === "connected" ? "done" : dStatus.status === "connecting" ? "working" : "blocked";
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
      if (st === "connected") return t("settings.machineStateConnected");
      if (st === "connecting") return t("settings.machineStateConnecting");
      if (st === "needs_login") return t("settings.machineStateNeedsLogin");
      if (st === "unreachable") return t("settings.machineStateUnreachable");
      if (st === "not_installed") return t("settings.machineStateNotInstalled");
      if (st === "offline") return t("settings.machineStateOffline");
      return String(st || "").replace(/_/g, " ");
    };

    const machinesBody = v_flex()
      .w_full()
      .gap(0)
      .child(
        h_flex()
          .w_full()
          .px(8)
          .py(6)
          .border_b(1)
          .border_color(c.borderSubtle)
          .items_center()
          .justify_between()
          .gap(10)
          .child(
            h_flex()
              .flex_1()
              .min_w(0)
              .gap(10)
              .items_center()
              .child(this.sectionIcon(c, "monitor", dStatus.status === "connected" ? "emerald" : "blocked"))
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
                      .child(div().text_size(UI.fsControl).font_medium().text_color(c.fg).child(localRowTitle))
                      .child(zedPill(c, { label: localPillLabel, tone: daemonTone, size: "xs", dot: true }))
                      .when(multiHost, (el) =>
                        el.child(
                          zedPill(c, {
                            label:
                              localOvCount > 0
                                ? t("settings.scopeBadgeCustomCount", { count: localOvCount })
                                : t("settings.scopeBadgeCommon"),
                            tone: localOvCount > 0 ? "accent" : "neutral",
                            size: "xs",
                          })
                        )
                      )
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
                      { size: UI.fsMeta, color: dStatus.status === "incompatible" ? c.error : c.dim, flex: false }
                    )
                  )
              )
          )
          .when(dStatus.status !== "connected" || (multiHost && localOvCount > 0), (el) =>
            el.child(
              h_flex()
                .flex_none()
                .gap(6)
                .items_center()
                .when(dStatus.status !== "connected", (sub) =>
                  sub.child(
                    zedBtn(c, {
                      id: "set-daemon-reconnect",
                      label: t("daemon.reconnect"),
                      icon: "refresh-cw",
                      size: "xs",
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
                      size: "xs",
                      onClick: () => resetScopeSettings(LOCAL_SCOPE_ID, null),
                    })
                  )
                )
            )
          )
      )
      .when(remotes.length === 0, (el) =>
        el.child(div().px(14).py(10).text_size(UI.fsMeta).text_color(c.dim).child(t("settings.noRemoteMachines")))
      )
      .children(
        remotes.map((m, idx) => {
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
          const tone =
            protoMismatch || notInstalled || peerUnreachable
              ? peerState === "reconnecting"
                ? "working"
                : "blocked"
              : isOnline
                ? "done"
                : m.state === "connecting"
                  ? "working"
                  : "blocked";
          const pillLabel = protoMismatch
            ? errCode
            : notInstalled
              ? t("settings.machineStateNotInstalled")
              : peerUnreachable
                ? peerState === "reconnecting"
                  ? t("settings.machineStateConnecting")
                  : t("settings.machineStateUnreachable")
                : isOnline
                  ? t("settings.machineStateConnected")
                  : stateLabel(m.state || "offline");
          const busy = Boolean(this.machineBusy[m.name]);
          const needsLogin = m.state === "needs_login";
          const loginCmd = `hc machine login ${m.name}`;
          const installPrompt = `Read https://raw.githubusercontent.com/isac322/herdr-keep/main/RECIPE.md and install herdr-keepd (--daemon-only) on remote machine ${m.name} (${m.target || m.name}), then verify with herdr-keepd status --json.`;
          const askRm = this.confirmRmMachine === m.name;
          const daemonSuffix = daemonVer ? ` · keepd ${daemonVer} (v${protoVer ?? "?"})` : "";
          const ovCnt = this.countTotalOverridesCached(m.name);

          return v_flex()
            .w_full()
            .px(8)
            .py(6)
            .bg(idx % 2 === 0 ? c.rowAlt : "#00000000")
            .border_b(1)
            .border_color(c.borderSubtle)
            .gap(6)
            .child(
              h_flex()
                .items_center()
                .justify_between()
                .gap(8)
                .child(
                  h_flex()
                    .flex_1()
                    .min_w(0)
                    .gap(10)
                    .items_center()
                    .child(this.sectionIcon(c, "server", isOnline ? "emerald" : "blocked"))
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
                            .child(div().text_size(UI.fsControl).font_medium().text_color(c.fg).child(`@${m.name}`))
                            .child(zedPill(c, { label: pillLabel, tone, size: "xs", dot: true }))
                            .when(multiHost, (el) =>
                              el.child(
                                zedPill(c, {
                                  label:
                                    ovCnt > 0
                                      ? t("settings.scopeBadgeCustomCount", { count: ovCnt })
                                      : t("settings.scopeBadgeCommon"),
                                  tone: ovCnt > 0 ? "accent" : "neutral",
                                  size: "xs",
                                })
                              )
                            )
                        )
                        .child(
                          flexTruncateText(
                            `${m.target || "ssh"} · ${stateLabel(m.state || "offline")}${m.version ? ` · hc ${m.version}` : ""}${daemonSuffix}`,
                            { size: UI.fsMeta, color: c.dim, flex: false }
                          )
                        )
                    )
                )
                .child(
                  h_flex()
                    .flex_none()
                    .gap(6)
                    .items_center()
                    .when(multiHost && ovCnt > 0, (el) =>
                      el.child(
                        zedBtn(c, {
                          id: `set-m-scope-reset-${m.name}`,
                          label: t("settings.scopeClearAll"),
                          icon: "rotate-ccw",
                          size: "xs",
                          onClick: () => resetScopeSettings(m.name, null),
                        })
                      )
                    )
                    .when(!askRm && !busy, (el) =>
                      el.child(
                        zedBtn(c, {
                          id: `set-m-rm-${m.name}`,
                          label: t("common.remove"),
                          size: "xs",
                          onClick: (_e, cx) => {
                            this.confirmRmMachine = m.name;
                            cx.notify();
                          },
                        })
                      )
                    )
                    .when(busy, (el) =>
                      el.child(div().text_size(UI.fsMeta).text_color(c.muted).child(t("settings.agentWorking")))
                    )
                )
            )
            .when(protoMismatch, (el) =>
              el.child(
                div()
                  .px(10)
                  .py(7)
                  .bg(c.blockedSurface)
                  .text_size(UI.fsMeta)
                  .text_color(c.blocked)
                  .child(t("daemon.peerIncompatible", { name: m.name, code: errCode }))
              )
            )
            .when(notInstalled && !protoMismatch, (el) =>
              el.child(
                h_flex()
                  .px(10)
                  .py(7)
                  .bg(c.blockedSurface)
                  .items_center()
                  .justify_between()
                  .gap(8)
                  .child(
                    div()
                      .flex_1()
                      .min_w(0)
                      .text_size(UI.fsMeta)
                      .text_color(c.blocked)
                      .child(t("daemon.peerNotInstalledHint", { name: m.name }))
                  )
                  .child(
                    zedBtn(c, {
                      id: `set-m-copy-keepd-${m.name}`,
                      label: this.copiedKeepdPrompt === m.name ? t("common.copied") : t("daemon.copyInstallPrompt"),
                      size: "xs",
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
                  .px(10)
                  .py(7)
                  .bg(c.blockedSurface)
                  .text_size(UI.fsMeta)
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
                  .px(10)
                  .py(7)
                  .bg(c.blockedSurface)
                  .items_center()
                  .justify_between()
                  .gap(8)
                  .child(
                    div()
                      .flex_1()
                      .min_w(0)
                      .text_size(UI.fsMeta)
                      .text_color(c.blocked)
                      .child(t("settings.loginRequired", { cmd: loginCmd }))
                  )
                  .child(
                    zedBtn(c, {
                      id: `set-m-copy-${m.name}`,
                      label: this.copiedLogin === loginCmd ? t("common.copied") : t("common.copy"),
                      size: "xs",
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
                    .justify_between()
                    .items_center()
                    .pt(2)
                    .child(
                      div()
                        .text_size(UI.fsMeta)
                        .text_color(c.muted)
                        .child(t("settings.removeMachineConfirm", { name: m.name }))
                    )
                    .child(
                      h_flex()
                        .gap(6)
                        .child(
                          zedBtn(c, {
                            id: `set-m-rm-cancel-${m.name}`,
                            label: t("common.cancel"),
                            size: "xs",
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
                            variant: "dangerGhost",
                            size: "xs",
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
            .px(14)
            .py(7)
            .text_size(UI.fsMeta)
            .text_color(c.done)
            .child(this.machineNotice || ""),
          { duration: 180, opacityDuration: 150 }
        )
      );

    const machinesCard = this.bentoCard(c, {
      id: "set-card-machines",
      icon: "server",
      tone: "blue",
      title: t("settings.cardMachinesTitle"),
      subtitle: t("settings.cardMachinesSub"),
      rightEl: zedBtn(c, {
        id: "set-m-refresh",
        label: t("common.refresh"),
        icon: "refresh-cw",
        size: "xs",
        onClick: () => {
          this._scope?.spawn(async (c2, isClosed) => {
            await refreshMachinesList();
            if (!isClosed()) c2.notify();
          });
        },
      }),
      bodyEl: machinesBody,
      footerEl: h_flex()
        .w_full()
        .justify_between()
        .items_center()
        .gap(8)
        .child(
          div()
            .text_size(UI.fsMeta)
            .text_color(c.dim)
            .child(t("settings.hostsCount", { count: machinesUi.length }))
        )
        .child(
          zedBtn(c, {
            id: "set-m-add",
            label: t("settings.addMachine"),
            icon: "plus",
            variant: "primary",
            size: "xs",
            onClick: () => {
              safeCloseOverlay(this.liveProps().overlay);
              run("mod.open", { name: "machine-add" });
            },
          })
        ),
    });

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
    for (let i = 0; i < rawEntries.length; i += gridCols) {
      gridRows.push(rawEntries.slice(i, i + gridCols));
    }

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

    // Tiles touch: no grid lines or gaps between them, so the grid reads as one block.
    const gridCell = (cell: Element) => h_flex().flex_1().min_w(0).child(cell);
    const gridInner = v_flex()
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
                    .h(58)
                    .px(4)
                    .py(6)
                    .gap(5)
                    .items_center()
                    .justify_center()
                    .bg(isPinned ? c.selected : isReady ? c.raised : c.canvas)
                    .when(isPinned, (el) => el.border_1().border_color(c.accent))
                    .when(isReady && !isPinned, (el) => el.hover((sh) => sh.bg(c.hover)))
                    .tooltip(tileTip)
                    .when(isPinned, (el) =>
                      el.child(
                        div()
                          .absolute()
                          .top(3)
                          .right(3)
                          .px(4)
                          .h(Math.max(14, UI.fsMicro + 4))
                          .bg(c.accent)
                          .flex()
                          .items_center()
                          .justify_center()
                          .text_size(UI.fsMicro)
                          .font_semibold()
                          .text_color(c.accentFg)
                          .child(String(entry.pinIndex + 1))
                      )
                    )
                    .when(isReady && !isPinned, (el) =>
                      el.child(div().absolute().top(5).right(5).w(5).h(5).rounded_full().bg(c.done))
                    )
                    .child(renderAgentIcon(entry, 20, { c, opacity: isReady ? 1 : 0.24 }))
                    .child(
                      flexTruncateText(entry.name, {
                        size: UI.fsMeta,
                        weight: isPinned ? "semibold" : "medium",
                        color: isReady ? c.fg : c.dim,
                        flex: false,
                      })
                    )
                    .when(!isReady, (el) => el.opacity(0.45));

                  return zedInteractive(tileFace, {
                    id: `set-ag-tile-${entry.id}`,
                    role: "button",
                    label: entry.name,
                    enabled: isReady,
                    cursorPointer: isReady,
                    meta: { selected: isPinned },
                    onClick: (_e, c2) => {
                      if (!isReady) return;
                      const installedIds = rawEntries.filter((x) => x.installed).map((x) => x.id);
                      const res = toggleMachineAgentPin(inspectMachine, entry.id, installedIds);
                      this._agentPinLimitHit = res.limitReached;
                      this.agentEntries = reconcileMachineAgentPins(inspectMachine, rawEntries);
                      c2.notify();
                    },
                  });
                }),
                ...Array.from({ length: Math.max(0, gridCols - rowItems.length) }, (_v, padIdx) =>
                  div().id(`set-ag-pad-${rowIdx}-${padIdx}`).flex_1().min_w(0).h(58).bg(c.canvas)
                ),
              ].map(gridCell)
            )
        )
      );

    const needsGridScroll = gridRows.length > 4;
    const agentsBody = needsGridScroll
      ? zedScrollRegion(
          v_flex().w_full().h(235).overflow_hidden().overflow_y_scrollbar().child(gridInner),
          "set-ag-grid-scroll",
          this.agentGridScroll,
          { trackScroll: true }
        )
      : gridInner;

    const statusBadge = offline
      ? zedPill(c, { label: t("settings.machineStateOffline"), tone: "neutral", size: "xs" })
      : !this.agentsLoaded
        ? zedPill(c, { label: t("settings.agentChecking"), tone: "neutral", size: "xs" })
        : zedPill(c, {
            label: `${pinnedCount}/${MAX_PINNED_AGENTS}`,
            tone: this._agentPinLimitHit ? "blocked" : "accent",
            size: "xs",
            tooltip: t("agents.pinLimitTip", { max: MAX_PINNED_AGENTS }),
          });

    const hostSwitcher =
      machinesUi.length > 1
        ? machinesUi.length <= 3
          ? zedSeg(
              c,
              "set-ag-host",
              machinesUi.map((m) => ({ value: m.scope, label: m.label })),
              activeInspect,
              selectAgentHost
            )
          : h_flex()
              .id("set-ag-host-wrap")
              .flex_wrap()
              .gap(4)
              .items_center()
              .children(
                machinesUi.map((m, mIdx) =>
                  zedBtn(c, {
                    id: `set-ag-host-${mIdx}`,
                    label: m.label,
                    size: "xs",
                    variant: m.scope === activeInspect ? "primary" : "default",
                    onClick: (_e, c2) => selectAgentHost(m.scope, c2),
                  })
                )
              )
        : null;

    const agentsCard = this.bentoCard(c, {
      id: "set-card-agents",
      icon: "terminal",
      tone: "indigo",
      title: t("settings.cardAgentsTitle"),
      subtitle: t("settings.cardAgentsSub"),
      rightEl: h_flex()
        .gap(6)
        .items_center()
        .child(statusBadge)
        .when(Boolean(hostSwitcher), (el) => el.child(hostSwitcher!)),
      bodyEl: agentsBody,
    });

    const appKey = buildShortcutMap()("app.settings");
    const hostBtn = (id: string, label: string, section: Record<string, any>) =>
      zedBtn(c, {
        id,
        label,
        icon: "external-link",
        size: "xs",
        onClick: () => {
          safeCloseOverlay(this.liveProps().overlay);
          run("app.settings", section);
        },
      });
    const hostCard = this.bentoCard(c, {
      id: "set-host-utility-bar",
      icon: "settings",
      tone: "cyan",
      title: t("settings.cardHostTitle"),
      subtitle: t("settings.cardHostSub"),
      bodyEl: h_flex()
        .w_full()
        .px(8)
        .py(6)
        .gap(8)
        .items_center()
        .flex_wrap()
        .bg(c.popover)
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
      ["set-card-handoff", this.renderHandoffCard(c)],
      ["set-card-agents", agentsCard],
      ["set-host-utility-bar", hostCard],
    ];
  }

  /** ‘머신 전환’: defaults for moving a thread to another machine (fleet-wide; the system tab has no scope switch). */
  renderHandoffCard(c: ThemePalette): Element {
    // sessionHandoff is machine-scoped. System has no tab-wide scope switch, so this card carries
    // its own: Fleet Common, or one machine whose override it reads, edits and clears.
    const machines = this.getMachinesForScopeUi();
    const showScope = this.hasScopeSwitchUi();
    // A machine that left the list drops the selection, so it is not re-selected silently later.
    if (this._hoScope && !(showScope && machines.some((m) => m.scope === this._hoScope))) this._hoScope = null;
    const hoScope = this._hoScope;
    const fleet = this._rc?.fleet || getFleetSettings();
    const fleetCfg = { ...DEFAULT_SESSION_HANDOFF, ...(fleet.sessionHandoff || {}) };
    const scoped = hoScope ? this.getScopeSettingsCached(hoScope) : null;
    const hoCfg = scoped ? { ...DEFAULT_SESSION_HANDOFF, ...(scoped.sessionHandoff || {}) } : fleetCfg;
    const hasOv = Boolean(hoScope && hasScopeOverride(hoScope, "sessionHandoff"));
    const updateHo = (patch: Record<string, any>) =>
      updateScopeSettings(hoScope, { sessionHandoff: { ...hoCfg, ...patch } });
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
        if (fields.every((f) => sameField(next, fleetCfg, f))) resetScopeSettings(hoScope, "sessionHandoff");
        else updateHo({ [field]: base[field] });
      };
      return {
        modified,
        resetAction: modified ? reset : null,
        resetTip: hoScope ? t("settings.scopeRevertToCommon") : null,
      };
    };
    const pick = (scope: string | null, c2: Context) => {
      this._hoScope = scope;
      c2?.notify?.();
    };
    const scopeSeg = showScope
      ? zedSeg(
          c,
          "set-ho-scope-sel",
          [
            { value: "__all__", label: t("settings.scopeAll") },
            ...machines.map((m) => ({ value: m.scope, label: m.label })),
          ],
          hoScope ?? "__all__",
          (v, c2) => pick(v === "__all__" ? null : v, c2)
        )
      : null;
    // In Fleet Common, machines that keep their own settings are listed with a jump and a revert.
    const overrideRows = hoScope
      ? []
      : this.getKeyScopeOverridesCached("sessionHandoff").map((ov) =>
          h_flex()
            .id(`set-ho-ov-${ov.scope}`)
            .w_full()
            .px(8)
            .py(6)
            .gap(10)
            .items_center()
            .justify_between()
            .bg(c.accentSurface)
            .border_t(1)
            .border_color(c.borderSubtle)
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
                    onClick: showScope ? (_e, c2) => pick(ov.scope, c2) : undefined,
                  })
                )
                .child(
                  flexTruncateText(t("settings.handoffMachineOverrideDesc"), {
                    size: UI.fsMeta,
                    color: c.dim,
                    flex: false,
                  })
                )
            )
            .child(
              zedBtn(c, {
                id: `set-ho-ov-reset-${ov.scope}`,
                label: t("settings.scopeRevertToCommon"),
                icon: "rotate-ccw",
                size: "xs",
                onClick: () => resetScopeSettings(ov.scope, "sessionHandoff"),
              })
            )
        );
    const machineBar = hoScope
      ? h_flex()
          .id("set-ho-scope-banner")
          .w_full()
          .px(14)
          .py(8)
          .gap(10)
          .items_center()
          .justify_between()
          .bg(hasOv ? c.accentSurface : c.chrome)
          .border_b(1)
          .border_color(c.borderSubtle)
          .child(
            flexTruncateText(hasOv ? t("settings.handoffMachineOwn") : t("settings.handoffMachineInherits"), {
              size: UI.fsMeta,
              color: c.dim,
              flex: false,
            })
          )
          .when(hasOv, (el) =>
            el.child(
              zedBtn(c, {
                id: "set-ho-scope-reset",
                label: t("settings.scopeRevertToCommon"),
                icon: "rotate-ccw",
                size: "xs",
                onClick: () => resetScopeSettings(hoScope, "sessionHandoff"),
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
    return this.bentoCard(c, {
      id: "set-card-handoff",
      icon: "arrow-up-right",
      tone: "blue",
      title: t("settings.cardHandoffTitle"),
      subtitle: t("settings.cardHandoffSub"),
      rightEl: scopeSeg,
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
        .child(this.renderHoAdvancedHeader(c, advItems))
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
                      zedSwitch(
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
        .children(overrideRows),
    });
  }

  /** The search field in the dialog head: ↑/↓ move through results, Enter opens, Esc clears. */
  renderSearchField(c: ThemePalette, results: SearchEntry[], compact: boolean, cx: Context): Element {
    const label = t("settings.searchPlaceholder");
    const hasQuery = Boolean(this.searchInput.value());
    return h_flex()
      .w(compact ? 168 : 232)
      .flex_none()
      .child(
        zedInputBar(c, {
          id: "set-search",
          input: this.searchInput,
          label,
          placeholder: label,
          cx,
          h: 24,
          textSize: UI.fsControl,
          placeholderIcon: "search",
          placeholderIconSize: 12,
          trailing: hasQuery
            ? zedIconBtn(c, {
                id: "set-search-clear",
                icon: "x",
                tip: t("common.clearSearch"),
                size: 20,
                iconSize: 11,
                onClick: (_e, c2) => {
                  this.clearSearch(c2);
                  this.searchInput.focus();
                },
              })
            : null,
          onKeyDown: (ev, c2) => {
            const nk = normalizeKey(ev);
            if (!nk.unmodified) return;
            if (nk.key === "escape" && hasQuery) {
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
        }).tooltip(`${label} (${isMacPlatform() ? "⌘F" : "Ctrl+F"})`)
      );
  }

  /** Where a result lives: ‘Tab › Card’, or ‘Thread lifecycle › Active → Settled’ for an edge. */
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
    const head = h_flex()
      .id("set-search-head")
      .w_full()
      .flex_none()
      .px(16)
      .pt(12)
      .pb(8)
      .gap(12)
      .items_center()
      .justify_between()
      .child(
        div()
          .flex_none()
          .text_size(UI.fsMeta)
          .font_semibold()
          .text_color(c.muted)
          .child(t("settings.searchCount", { n: results.length }))
      )
      .when(!compact && results.length > 0, (el) =>
        el.child(flexTruncateText(t("settings.searchKeys"), { size: UI.fsMeta, color: c.dim, flex: false }))
      );
    if (!results.length) {
      return v_flex()
        .flex_1()
        .min_h(0)
        .w_full()
        .bg(c.chrome)
        .child(head)
        .child(
          v_flex()
            .id("set-search-empty")
            .flex_1()
            .w_full()
            .px(16)
            .gap(8)
            .items_center()
            .justify_center()
            .child(svg(I("search")).w(16).h(16).text_color(c.dim))
            .child(
              div()
                .text_size(UI.fsControl)
                .font_medium()
                .text_color(c.fg)
                .child(t("settings.searchEmpty", { q: query }))
            )
            .child(div().text_size(UI.fsMeta).text_color(c.dim).child(t("settings.searchEmptyHint")))
        );
    }
    const ms = this.getScopeSettingsCached(this._targetScope);
    const rows = results.map((e, i) => {
      const sel = i === this._searchSel;
      const tabDef = SETTINGS_TABS.find((tb) => tb.id === e.tab) || SETTINGS_TABS[0];
      const title = t(e.title);
      return zedListRow(
        h_flex()
          .w_full()
          .flex_none()
          .items_stretch()
          .bg(sel ? c.selected : c.popover)
          .border_b(1)
          .border_color(c.borderSubtle)
          .hover((sh) => sh.bg(sel ? c.selected : c.hover))
          .child(
            div()
              .w(2)
              .flex_none()
              .bg(sel ? c.accent : "#00000000")
          )
          .child(
            h_flex()
              .flex_1()
              .min_w(0)
              .px(8)
              .py(6)
              .gap(12)
              .items_center()
              .child(
                svg(I(tabDef.icon))
                  .w(13)
                  .h(13)
                  .flex_none()
                  .text_color(sel ? c.accentText : c.muted)
              )
              .child(
                v_flex()
                  .flex_1()
                  .min_w(0)
                  .gap(2)
                  .child(flexTruncateText(title, { size: UI.fsControl, weight: "medium", color: c.fg, flex: false }))
                  .child(flexTruncateText(this.searchPlace(e, ms), { size: UI.fsMeta, color: c.dim, flex: false }))
              )
              .child(
                svg(I("chevron-right"))
                  .w(12)
                  .h(12)
                  .flex_none()
                  .text_color(sel ? c.fg : c.dim)
              )
          ),
        {
          id: `set-search-result-${i}`,
          label: title,
          selected: sel,
          onHover: (hovered, c2) => {
            if (!hovered || this._searchSel === i) return;
            this._searchSel = i;
            c2?.notify?.();
          },
          onClick: (_e, c2) => this.openSearchResult(e, c2),
        }
      );
    });
    return v_flex()
      .flex_1()
      .min_h(0)
      .w_full()
      .bg(c.chrome)
      .child(head)
      .child(
        zedScrollRegion(
          v_flex()
            .flex_1()
            .min_h(0)
            .w_full()
            .px(16)
            .overflow_y_scrollbar()
            .children(rows)
            .child(div().w_full().h(16).flex_none()),
          "set-search-results",
          this.searchScroll,
          { trackScroll: true }
        )
      );
  }

  /** ‘Advanced options’ fold inside the machine-switch card, with what it holds when folded. */
  renderHoAdvancedHeader(c: ThemePalette, items: Array<{ title: string; changed: boolean }>): Element {
    const open = this._open[HO_ADV];
    const title = t("settings.advancedOptions");
    return zedDisclosureHeader(
      h_flex()
        .w_full()
        .px(8)
        .py(6)
        .gap(8)
        .items_center()
        .bg(c.chrome)
        .border_b(1)
        .border_color(c.borderSubtle)
        .hover((sh) => sh.bg(c.hover))
        .child(
          svg(I(open ? "chevron-down" : "chevron-right"))
            .w(13)
            .h(13)
            .flex_none()
            .text_color(c.muted)
        )
        .child(div().flex_none().text_size(UI.fsControl).font_medium().text_color(c.fg).child(title))
        .when(!open, (el) => el.child(flexTruncateText(disclosureSummary(items), { size: UI.fsMeta, color: c.dim }))),
      {
        id: `${HO_ADV}-toggle`,
        label: t(open ? "settings.discHide" : "settings.discShow", { name: title }),
        expanded: open,
        onToggle: (c2) => {
          this._open[HO_ADV] = !open;
          c2?.notify?.();
        },
      }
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
      const activeLocale = getActiveLocale();
      return withActiveLocale(activeLocale, () => {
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
          const shortcut = buildShortcutMap();
          if (!checking() && activeLocale !== this._locLocale && !this._locSyncPending) {
            this._locSyncPending = true;
            cx?.spawn?.(async (c2) => {
              await c2.sleep?.(0);
              this._locSyncPending = false;
              if (this._closed) return;
              this.syncLocationLocale();
              c2?.notify?.();
            });
          }

          const chromeH = measuredHeight(this._chromeH, "chrome", SETTINGS_CHROME_FALLBACK_H);
          const isClosed = () => Boolean(this._closed);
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
            // Thread lifecycle: presets + graph stay put and only the detail pane scrolls, unless the
            // dialog leaves the pane less than LC_DETAIL_MIN px, when the whole tab scrolls as a page.
            const ms = this.getScopeSettingsCached(this._targetScope);
            const { banners, empty } = this.renderLcBanners(c);
            // Banners slide open inside the body and push the content down; the dialog keeps its size.
            const bannerEl = this.bannerReveal("set-lc-banners", banners);
            const top = v_flex()
              .id("set-lc-top")
              .w_full()
              .flex_none()
              .child(bannerEl)
              .child(
                empty ||
                  measureHeight(
                    v_flex().id("set-lc-main").w_full().flex_none().child(this.renderLcTop(c, ms)),
                    this._lcH,
                    "top",
                    isClosed
                  )
              );
            const sep = div().w_full().flex_none().border_t(1).border_color(c.borderStrong);
            const pane = () =>
              v_flex()
                .w_full()
                .relative()
                .top(this._enter.lcPane ? 6 : 0)
                .opacity(this._enter.lcPane ? 0 : 1)
                .transition("opacity", { duration: 150, easing: "ease-out" })
                .transition("top", { duration: 150, easing: "ease-out" })
                .child(this.renderLcDetail(c, ms));
            const flow = this.lcFlowMode();
            if (empty) {
              bodyRegion = zedScrollRegion(
                v_flex().flex_1().min_h(0).w_full().px(16).pt(10).pb(16).overflow_y_scrollbar().child(top),
                "set-body-scroll-automation",
                this.tabScrolls.automation,
                { trackScroll: true }
              );
            } else if (flow) {
              bodyRegion = zedScrollRegion(
                v_flex()
                  .flex_1()
                  .min_h(0)
                  .w_full()
                  .px(16)
                  .pt(10)
                  .pb(16)
                  .overflow_y_scrollbar()
                  .child(top)
                  .child(sep)
                  .child(v_flex().w_full().min_h(160).pt(10).pb(14).child(pane()))
                  .child(div().id("set-lc-flow-end").w_full().h(1).flex_none()),
                "set-body-scroll-automation",
                this.tabScrolls.automation,
                { trackScroll: true }
              );
            } else {
              bodyRegion = v_flex()
                .id("set-body-scroll-automation")
                .flex_1()
                .min_h(0)
                .w_full()
                .px(16)
                .pt(10)
                .overflow_hidden()
                .child(top)
                .child(sep)
                .child(
                  zedScrollRegion(
                    v_flex()
                      .flex_1()
                      .min_h(0)
                      .w_full()
                      .overflow_y_scrollbar()
                      .child(v_flex().w_full().flex_1().pt(10).pb(14).child(pane())),
                    "set-lc-detail-scroll",
                    this.lcDetailScroll,
                    { trackScroll: true }
                  )
                );
            }
          } else {
            const sections =
              this._tab === "display"
                ? this.displaySections(c, s)
                : this._tab === "storage"
                  ? this.storageSections(c, s, cx)
                  : this.systemSections(c);
            // Cards are the scroll list's own items, so a search result can scroll one into view.
            // The bottom spacer plus the gap keeps 16px under the last card.
            bodyRegion = zedScrollRegion(
              v_flex()
                .flex_1()
                .min_h(0)
                .w_full()
                .bg(c.chrome)
                .overflow_y_scrollbar()
                .px(16)
                .pt(16)
                .gap(12)
                .on_size_change((sz, c2) => {
                  if (this._closed || !sz) return;
                  const zoom = hostZoom();
                  const nextW = Math.ceil(sz.width / zoom);
                  if (nextW > 0 && Math.abs(nextW - this._bodyWidth) >= 24) {
                    this._bodyWidth = nextW;
                    c2?.notify?.();
                  }
                })
                .children(sections.map(([, el]) => el))
                .child(div().w_full().h(4).flex_none()),
              `set-body-scroll-${this._tab}`,
              this.tabScrolls[this._tab],
              { trackScroll: true }
            );
            if (this._reveal) {
              this.revealSection(
                sections.map(([key]) => key),
                this.tabScrolls[this._tab]
              );
            }
          }
          // Same height on every tab, set by the window alone: switching tab, machine or language never
          // moves the dialog or its close button. Content that does not fit scrolls inside the body.
          const dialogH = this.settingsDialogH();
          const toastEl = this._tab === "automation" ? this.renderLcToast(c) : null;

          const activeTabDef = SETTINGS_TABS.find((tb) => tb.id === this._tab) || SETTINGS_TABS[0];
          const showScopeSwitcher = !query && (this._tab === "automation" || this._tab === "storage");
          const scopeEl = showScopeSwitcher ? this.renderScopeSwitcher(c, compact) : null;
          const ddMenu =
            scopeEl && (compact || this.getMachinesForScopeUi().length > 3) ? this.renderScopeDropdownMenu(c) : null;
          const anyMachineBusy = Object.values(this.machineBusy || {}).some(Boolean);
          setQaScopeMeta(this._scope, {
            busy: Boolean(anyMachineBusy || this._agentProbeInFlight || this._rc?.state?.cleanupRunning),
          });

          return zedDialogFrame(c, {
            id: "keep-settings-card",
            width: 940,
            height: dialogH,
            captureEscape: Boolean(ddMenu || this.searchInput.value()),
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
                this.machineMenuOpen = false;
                this.searchInput.focus();
                (c2 || cx).notify();
                return;
              }
              if (nk.key === "escape" && nk.unmodified) {
                if (this.machineMenuOpen) {
                  this.machineMenuOpen = false;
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
            // The chrome paints over the body so the scope menu can hang from its own control
            // (`top: 100%`) and still cover the body; a constant `top` from the dialog edge drifts
            // a device pixel from the control at fractional zooms. The body starts below the
            // measured chrome, which rounds to exactly the chrome's edge. The offset is this box's
            // padding, not the body's margin: a `flex_1` body with a top margin keeps the full box
            // height and overflows it by the chrome height, so its last rows can never scroll in.
            child: v_flex()
              .relative()
              .size_full()
              .pt(chromeH)
              .bg(c.chrome)
              .overflow_hidden()
              .child(bodyRegion)
              .when(Boolean(ddMenu), (el) =>
                el.child(
                  zedInteractive(div().absolute().inset_0(), {
                    id: "set-scope-dd-backdrop",
                    role: "button",
                    label: "Close scope menu",
                    cursorPointer: false,
                    stopProp: true,
                    onMouseDownLeft: (_e, c2) => {
                      this.machineMenuOpen = false;
                      c2.notify();
                    },
                    onClick: (_e, c2) => {
                      this.machineMenuOpen = false;
                      c2?.notify?.();
                    },
                  })
                )
              )
              .child(
                measureHeight(
                  v_flex().id("set-chrome").absolute().top(0).left(0).right(0),
                  this._chromeH,
                  "chrome",
                  () => Boolean(this._closed)
                )
                  .child(
                    zedDlgHead(c, {
                      icon: query ? "search" : "settings",
                      title: query ? t("settings.searchPlaceholder") : t(activeTabDef.labelKey),
                      rightEl: h_flex()
                        .gap(12)
                        .pr(8)
                        .items_center()
                        .child(this.renderSearchField(c, results, compact, cx))
                        .when(Boolean(!compact && shortcut("mod.open:keep-settings")), (el) =>
                          el.child(zedKbd(c, shortcut("mod.open:keep-settings")))
                        ),
                      onClose: () => safeCloseOverlay(this.liveProps().overlay),
                      closeId: "set-close-btn",
                    })
                  )
                  .child(
                    h_flex()
                      .w_full()
                      .px(16)
                      .border_b(1)
                      .border_color(c.border)
                      .items_end()
                      .justify_between()
                      .gap(10)
                      .child(
                        h_flex()
                          .gap(4)
                          .items_center()
                          .children(
                            SETTINGS_TABS.map((item) => {
                              const on = this._tab === item.id;
                              return zedTab(
                                h_flex()
                                  .h(SETTINGS_TAB_H)
                                  .px(compact ? 6 : 10)
                                  .gap(6)
                                  .border_b(2)
                                  .border_color(on ? c.accent : "#00000000")
                                  .items_center()
                                  .text_size(UI.fsControl)
                                  .font_weight(on ? 600 : 500)
                                  .text_color(on ? c.fg : c.muted)
                                  .hover((sh) => sh.text_color(c.fg))
                                  .when(!compact, (el) =>
                                    el.child(
                                      svg(I(item.icon))
                                        .w(13)
                                        .h(13)
                                        .flex_none()
                                        .text_color(on ? c.accentText : c.muted)
                                    )
                                  )
                                  .child(t(item.labelKey)),
                                {
                                  id: `set-nav-${item.id}`,
                                  label: t(item.labelKey),
                                  selected: on,
                                  onClick: (_e, c2) => {
                                    if (!isKeepLayoutActive()) {
                                      this._keepLayoutRequired = true;
                                      c2.notify();
                                      return;
                                    }
                                    // Picking a tab while searching leaves the results for that tab.
                                    if (this.searchInput.value()) this.searchInput.set_value("");
                                    this.selectTab(item.id, c2);
                                  },
                                }
                              );
                            })
                          )
                      )
                      .when(Boolean(scopeEl), (el) =>
                        el.child(
                          scopeEl!.when(Boolean(ddMenu), (wrap) =>
                            wrap.child(
                              div().id("set-scope-dd-anchor").absolute().top("100%").mt(4).right(0).child(ddMenu!)
                            )
                          )
                        )
                      )
                  )
              )
              .when(Boolean(toastEl), (el) => el.child(toastEl!)),
          });
        } finally {
          this._rc = null;
        }
      });
    }, this._scope);
  }
}

export const view = (scope: ViewScope) => new KeepSettings(scope);
