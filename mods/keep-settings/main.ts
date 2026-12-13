import {
  View,
  div,
  svg,
  type AsyncContext,
  type ClickEvent,
  type Color,
  type Context,
  type Element,
  type FocusHandle,
} from "gpui-kit";
import { v_flex, h_flex, InputState, ScrollHandle } from "gpui-base";
import {
  props,
  closeOverlay,
  home,
  knownAgents,
  pickFolder,
  run,
  hc,
  updates,
  checking,
  settings as hostSettings,
} from "herdr";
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
  setQaScopeMeta,
  withFrameSnapshot,
  createViewScope,
  normalizeKey,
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
  cleanup: "storage",
  system: "system",
  machines: "system",
  agents: "system",
  archived: "system",
  herdr: "system",
};

const AUTOMATION_OVERRIDE_KEYS = [
  "sidebarAutoSettleOnMerge",
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleKeepPullRequests",
  "snoozePresets",
  "snoozeWakePolicy",
  "sessionHandoff",
  "unloadSettledWhenIdle",
  "unloadGraceSeconds",
  "unloadSnoozedWhenIdle",
  "autoResumeOnUnsettle",
] as const;

const STORAGE_OVERRIDE_KEYS = [
  "worktreeCleanup.mode",
  "worktreeCleanup.worktreeOnDelete",
  "worktreeCleanup.worktreeOnClose",
  "worktreeCleanup.worktreeOnMerge",
  "worktreeCleanup.worktreeSettledAfterDays",
  "worktreeCleanup.worktreeAfterDays",
  "worktreeCleanup.worktreeUnchanged",
  "worktreeCleanup.worktreeKeepWhen",
  "settledThreadCleanupAction",
  "gitAutoFetchMinutes",
  "projectsBaseDir",
  "worktreeBaseDir",
  "scratchBaseDir",
] as const;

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
        worktreeAfterDays: null,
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
        worktreeAfterDays: null,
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
        worktreeAfterDays: 14,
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

  init(_props: Record<string, any> | undefined, cx: AsyncContext): void {
    this._closed = false;
    this._rc = null;
    this._agentProbeInFlight = false;
    this._agentProbeScope = null;
    this._pendingLocEdits = new Map();
    const p = props() || {};
    this._scope = createViewScope(this, cx, {
      modName: "keep-settings",
      overlay: (_props?.overlay ?? p?.overlay) as string | undefined,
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
      inp.on("change", (_e, c2) => {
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
    this._locLocale = loc;
    if (wasFocused) next.focus();
    old?.release();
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

  close(): void {
    if (isKeepLayoutActive()) {
      this.flushPendingLocEdits();
    } else {
      this.cancelPendingLocEdit();
    }
    this._closed = true;
    this._scope?.close();
    this._scope = null;
    this.projectsDirInput?.release?.();
    this.worktreeDirInput?.release?.();
    this.scratchDirInput?.release?.();
    this.browser?.release?.();
    this.handle?.release?.();
    this.ddScroll?.release?.();
    this.ddScroll = null;
    this.agentGridScroll?.release?.();
    this.agentGridScroll = null;
    for (const h of Object.values(this.tabScrolls || {})) {
      h?.release?.();
    }
    this.tabScrolls = {};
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
    }: {
      id: string;
      icon: string;
      tone?: ToneKind;
      title: string;
      subtitle?: string;
      rightEl?: Element | null;
      bodyEl: Element;
      footerEl?: Element | null;
    }
  ): Element {
    return v_flex()
      .id(id)
      .w_full()
      .rounded(0)
      .bg(c.popover)
      .border_1()
      .border_color(c.borderSubtle)
      .overflow_hidden()
      .child(
        h_flex()
          .w_full()
          .px(14)
          .py(11)
          .bg(c.chrome)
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
      )
      .child(v_flex().w_full().gap(0).child(bodyEl))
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
    const keyOverrides = scopeKey && showScopeUi && !inMachineScope ? this.getKeyScopeOverridesCached(scopeKey) : [];

    const showReset = Boolean(resetAction);
    const railColor: Color = warn ? c.blocked : scopeHasOv ? c.accent : modified || showReset ? c.selRail : "#00000000";

    const rowBg: Color = warn ? c.blockedSurface : scopeHasOv ? c.accentSurface : bg || c.popover;

    const effectiveOpacity =
      inMachineScope && scopeKey && !scopeHasOv && showScopeUi ? 0.8 : highlightNeeds && dimOff ? 0.68 : 1;

    const badgeItems: Element[] = [];
    if (scopeHasOv) {
      badgeItems.push(zedPill(c, { label: t("settings.scopeBadgeOverride"), size: "xs", tone: "accent" }));
    } else if (scopeKey && showScopeUi && !inMachineScope && keyOverrides.length > 0) {
      const first = keyOverrides[0];
      const lbl = keyOverrides.length === 1 ? first.label : `${first.label} +${keyOverrides.length - 1}`;
      badgeItems.push(
        zedPill(c, {
          id: `set-jump-ov-${scopeKey.replace(/\./g, "-")}`,
          label: t("settings.scopeBadgeCustomOn", { host: lbl }),
          size: "xs",
          tone: "indigo",
          tooltip: t("settings.scopeCustomJumpTip", { host: lbl }),
          onClick: (_e, cx) => this.selectTargetScope(first.scope, cx),
        })
      );
    }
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
          .px(12)
          .py(10)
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
          .px(12)
          .py(10)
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

  renderScopeSwitcher(c: ThemePalette): Element | null {
    const machines = this.getMachinesForScopeUi();
    if (!this.hasScopeSwitchUi()) return null;
    const isAll = !this._targetScope;

    if (machines.length <= 3) {
      return h_flex()
        .id("set-scope-bar")
        .flex_none()
        .h(30)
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
            .h(30)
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
            .child(div().text_size(UI.fsMeta).font_semibold().text_color(c.fg).child(ddLabel))
            .child(div().text_size(UI.fsMeta).text_color(c.dim).child(`(${machines.length})`))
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
    if (!this.machineMenuOpen || machines.length <= 3) return null;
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

  renderExternalNeverAlerts(c: ThemePalette): Element[] {
    const alerts: Array<
      | { type: "fleet"; scope: null; label: string }
      | { type: "machine"; scope: string; label: string }
      | { type: "project"; scope: string; ovKey: string; name: string }
    > = [];
    const fleetWc = (this._rc?.fleet || getFleetSettings()).worktreeCleanup || DEFAULT_WORKTREE_CLEANUP;
    const fleetNever = fleetWc.worktreeKeepWhen === "never";
    let fleetAlertAdded = false;
    if (!this._targetScope && fleetNever) {
      alerts.push({ type: "fleet", scope: null, label: t("settings.scopeAllFull") });
      fleetAlertAdded = true;
    }
    const scopesToCheck = this._targetScope ? [this._targetScope] : this.getMachinesForScopeUi().map((m) => m.scope);
    for (const sc of scopesToCheck) {
      const ms = this.getScopeSettingsCached(sc);
      const wc = ms.worktreeCleanup || DEFAULT_WORKTREE_CLEANUP;
      if (wc.worktreeKeepWhen === "never") {
        const explicitKeep = getScopeOverrides(sc)?.worktreeCleanup?.worktreeKeepWhen === "never";
        if (this._targetScope) {
          if (fleetNever && !fleetAlertAdded) {
            alerts.push({ type: "fleet", scope: null, label: t("settings.scopeAllFull") });
            fleetAlertAdded = true;
          }
          if (explicitKeep || !fleetNever) {
            alerts.push({ type: "machine", scope: sc, label: this.scopeLabel(sc) });
          }
        } else if (!fleetNever || explicitKeep) {
          alerts.push({ type: "machine", scope: sc, label: this.scopeLabel(sc) });
        }
      }
    }
    const st = this._rc?.state || getState();
    if (this._rc) this._rc.state = st;
    const allProjs = this.getAllProjectsCached(st);
    for (const pr of allProjs) {
      if (pr.isScratch || !pr.folder) continue;
      const prScope = pr.machine ? pr.machine : LOCAL_SCOPE_ID;
      if (this._targetScope && prScope !== this._targetScope) continue;
      const ovKey = projectOverrideKeyForProject(pr);
      if (!ovKey) continue;
      const ms = this.getScopeSettingsCached(prScope);
      const rawRule = ms.projectCleanupOverrides?.[ovKey];
      if (rawRule && rawRule.mode === "custom" && rawRule.worktreeKeepWhen === "never") {
        alerts.push({ type: "project", scope: prScope, ovKey, name: pr.name || ovKey });
      }
    }
    return alerts.map((al, idx) =>
      h_flex()
        .id(`set-ext-never-alert-${idx}`)
        .w_full()
        .px(12)
        .py(8)
        .bg(c.errorSurface)
        .border_1()
        .border_color(c.errorBorder)
        .items_center()
        .justify_between()
        .gap(10)
        .child(
          h_flex()
            .flex_1()
            .min_w(0)
            .gap(8)
            .items_center()
            .child(svg(I("alert-triangle")).w(14).h(14).flex_none().text_color(c.error))
            .child(
              flexTruncateText(
                al.type === "project"
                  ? t("settings.externalNeverProjAlert", { name: al.name })
                  : t("settings.externalNeverAlert", { host: al.label }),
                { size: UI.fsMeta, color: c.error, flex: false }
              )
            )
        )
        .child(
          zedBtn(c, {
            id: `set-ext-never-restore-${idx}`,
            label: t("settings.restoreSafeProtection"),
            size: "xs",
            onClick: (_e, c2) => {
              if (al.type === "fleet") {
                updateScopeSettings(null, {
                  worktreeCleanup: { ...fleetWc, worktreeKeepWhen: "uncommitted-changes" },
                });
              } else if (al.type === "machine") {
                const ms = getScopeSettings(al.scope);
                updateScopeSettings(al.scope, {
                  worktreeCleanup: { ...ms.worktreeCleanup, worktreeKeepWhen: "uncommitted-changes" },
                });
              } else {
                updateScopeSettings(al.scope, {
                  projectCleanupOverrides: {
                    [al.ovKey]: projectCleanupFieldPatch({ worktreeKeepWhen: "uncommitted-changes" }),
                  },
                });
              }
              c2.notify();
            },
          })
        )
    );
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
      icon: "list-filter",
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
              dimOff: !s.boringSidebarEnabled,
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
              dimOff: !projectGrouped || !s.boringSidebarMultilineRows,
              highlightNeeds: hl,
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
              stacked: true,
              modified: (s.sidebarProjectGroupingMode || "repository") !== DEFAULT_SETTINGS.sidebarProjectGroupingMode,
              highlightNeeds: hl,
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
              dimOff: s.sidebarWorkingShelfEnabled === false,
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
              stacked: true,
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

    const visualCard = this.bentoCard(c, {
      id: "set-card-visual-density",
      icon: "eye",
      tone: "indigo",
      title: t("settings.cardVisualDensityTitle"),
      subtitle: t("settings.cardVisualDensitySub"),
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
              dimOff: !s.uxGroupAttention,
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
              dimOff: !s.uxHighlightNeedsYou,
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
              stacked: true,
              modified: (s.uxSelectionStyle || "rail") !== DEFAULT_SETTINGS.uxSelectionStyle,
              highlightNeeds: hl,
              resetAction:
                (s.uxSelectionStyle || "rail") !== DEFAULT_SETTINGS.uxSelectionStyle
                  ? () => resetSettingKey("uxSelectionStyle")
                  : null,
            }
          )
        )
        .child(
          this.row(
            c,
            "set-ux-cmp",
            t("settings.cmpTitle"),
            t("settings.cmpDesc"),
            zedSwitch(
              c,
              "set-ux-cmp",
              Boolean(s.uxCompactRows),
              () => updateSettings({ uxCompactRows: !s.uxCompactRows }),
              { label: t("settings.cmpTitle") }
            ),
            {
              modified: Boolean(s.uxCompactRows) !== DEFAULT_SETTINGS.uxCompactRows,
              dimOff: !s.uxCompactRows,
              highlightNeeds: hl,
              resetAction:
                Boolean(s.uxCompactRows) !== DEFAULT_SETTINGS.uxCompactRows
                  ? () => resetSettingKey("uxCompactRows")
                  : null,
            }
          )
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
              dimOff: !s.uxQuietChrome,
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
      tone: "blue",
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
              stacked: true,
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
              stacked: true,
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
              dimOff: s.showRepoFavicons === false,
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
      icon: "terminal",
      tone: "blue",
      title: t("settings.cardTerminalSafetyTitle"),
      subtitle: t("settings.cardTerminalSafetySub"),
      bodyEl: v_flex()
        .w_full()
        .gap(0)
        .child(
          this.row(
            c,
            "set-filelinks",
            t("settings.fileLinksTitle"),
            t("settings.fileLinksDesc"),
            zedSwitch(
              c,
              "set-filelinks",
              s.openFileLinksInPanel !== false,
              () => updateSettings({ openFileLinksInPanel: !(s.openFileLinksInPanel !== false) }),
              { label: t("settings.fileLinksTitle") }
            ),
            {
              modified: (s.openFileLinksInPanel !== false) !== DEFAULT_SETTINGS.openFileLinksInPanel,
              dimOff: s.openFileLinksInPanel === false,
              highlightNeeds: hl,
              resetAction:
                (s.openFileLinksInPanel !== false) !== DEFAULT_SETTINGS.openFileLinksInPanel
                  ? () => resetSettingKey("openFileLinksInPanel")
                  : null,
            }
          )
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
              dimOff: !s.confirmThreadUnpin,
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
              dimOff: !s.confirmThreadArchive,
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
              dimOff: s.confirmThreadDelete === false,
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
              label: t("settings.resetRemembered"),
              size: "xs",
              onClick: (_e, c2) => {
                resetRememberedLocalPrefs();
                c2?.notify?.();
              },
            }),
            { stacked: true }
          )
        ),
    });

    return v_flex()
      .w_full()
      .gap(12)
      .child(sidebarModeCard)
      .child(this.bentoPair(sidebarOrgCard, visualCard))
      .child(this.bentoPair(appearanceCard, safetyCard));
  }

  renderAutomationTab(c: ThemePalette, s: KeepSettingsData): Element {
    const hl = Boolean(s.uxHighlightNeedsYou);
    const ms = this.getScopeSettingsCached(this._targetScope);
    const fleet = this._rc?.fleet || getFleetSettings();
    const inMachineScope = Boolean(this._targetScope);
    const baseRef = inMachineScope ? fleet : DEFAULT_SETTINGS;
    const isScopedMod = (k: string): boolean =>
      inMachineScope ? hasScopeOverride(this._targetScope, k) || ms[k] !== baseRef[k] : ms[k] !== DEFAULT_SETTINGS[k];

    const scopeBanner = this.renderScopeBanner(c, AUTOMATION_OVERRIDE_KEYS);
    const offlineBanner = this.renderOfflineBanner(c);
    const tabOvCount = this._targetScope ? countScopeOverrides(this._targetScope, AUTOMATION_OVERRIDE_KEYS) : 0;

    if (this._targetScope && this.scopeOnlyOverrides && tabOvCount === 0) {
      return v_flex()
        .w_full()
        .gap(12)
        .when(Boolean(scopeBanner), (el) => el.child(scopeBanner!))
        .when(Boolean(offlineBanner), (el) => el.child(offlineBanner!))
        .child(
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
            )
        );
    }

    const activePolicy = this.getActivePolicyPreset(ms);
    const policyPresetCard = this.bentoCard(c, {
      id: "set-card-policy-presets",
      icon: "sliders",
      tone: "indigo",
      title: t("settings.cardPolicyPresetsTitle"),
      subtitle: t("settings.cardPolicyPresetsSub"),
      bodyEl: h_flex()
        .w_full()
        .p(12)
        .gap(10)
        .items_stretch()
        .children(
          POLICY_PRESETS.map((p) => {
            const on = activePolicy === p.id;
            return zedInteractive(
              v_flex()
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
                .child(this.renderMiniPolicyDiagram(c, p.id))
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
                id: `set-preset-policy-${p.id}`,
                role: "button",
                label: t(p.titleKey),
                selected: on,
                onClick: (_e, c2) => {
                  updateScopeSettings(this._targetScope, p.patch);
                  c2.notify();
                },
              }
            );
          })
        ),
    });

    const settleDayOpts: Array<number | null> = [null, 1, 3, 7, 14, 30];
    const stepDays = (cur: number | null, dir: number): number | null => {
      const i = settleDayOpts.indexOf(cur);
      const idx = i === -1 ? 0 : i;
      return settleDayOpts[Math.max(0, Math.min(settleDayOpts.length - 1, idx + dir))];
    };
    const showKey = (key: string): boolean =>
      !(this._targetScope && this.scopeOnlyOverrides && !hasScopeOverride(this._targetScope, key));

    const autoSettleRows: Element[] = [];
    if (showKey("sidebarAutoSettleOnMerge")) {
      autoSettleRows.push(
        this.row(
          c,
          "set-as-merge",
          t("settings.automergeTitle"),
          t("settings.automergeDesc"),
          zedSwitch(
            c,
            "set-as-merge",
            Boolean(ms.sidebarAutoSettleOnMerge),
            () => updateScopeSettings(this._targetScope, { sidebarAutoSettleOnMerge: !ms.sidebarAutoSettleOnMerge }),
            { label: t("settings.automergeTitle") }
          ),
          {
            scopeKey: "sidebarAutoSettleOnMerge",
            modified: isScopedMod("sidebarAutoSettleOnMerge"),
            dimOff: !ms.sidebarAutoSettleOnMerge,
            highlightNeeds: hl,
            resetAction: isScopedMod("sidebarAutoSettleOnMerge")
              ? () => resetScopeSettings(this._targetScope, "sidebarAutoSettleOnMerge")
              : null,
          }
        )
      );
    }
    if (showKey("sidebarAutoSettleAfterDays")) {
      autoSettleRows.push(
        this.row(
          c,
          "set-as-days",
          t("settings.asDaysTitle"),
          t("settings.asDaysDesc"),
          zedStepper(
            c,
            "set-as-days",
            ms.sidebarAutoSettleAfterDays == null
              ? t("common.off")
              : t("time.daysCount", { n: ms.sidebarAutoSettleAfterDays }),
            () =>
              updateScopeSettings(this._targetScope, {
                sidebarAutoSettleAfterDays: stepDays(ms.sidebarAutoSettleAfterDays, -1),
              }),
            () =>
              updateScopeSettings(this._targetScope, {
                sidebarAutoSettleAfterDays: stepDays(ms.sidebarAutoSettleAfterDays, 1),
              })
          ),
          {
            scopeKey: "sidebarAutoSettleAfterDays",
            modified: isScopedMod("sidebarAutoSettleAfterDays"),
            dimOff: ms.sidebarAutoSettleAfterDays == null,
            highlightNeeds: hl,
            resetAction: isScopedMod("sidebarAutoSettleAfterDays")
              ? () => resetScopeSettings(this._targetScope, "sidebarAutoSettleAfterDays")
              : null,
          }
        )
      );
    }
    if (showKey("sidebarAutoSettleKeepPullRequests")) {
      autoSettleRows.push(
        this.row(
          c,
          "set-as-keeppr",
          t("settings.keepPrTitle"),
          t("settings.keepPrDesc"),
          zedSwitch(
            c,
            "set-as-keeppr",
            Boolean(ms.sidebarAutoSettleKeepPullRequests),
            () =>
              updateScopeSettings(this._targetScope, {
                sidebarAutoSettleKeepPullRequests: !ms.sidebarAutoSettleKeepPullRequests,
              }),
            { label: t("settings.keepPrTitle") }
          ),
          {
            scopeKey: "sidebarAutoSettleKeepPullRequests",
            modified: isScopedMod("sidebarAutoSettleKeepPullRequests"),
            dimOff: !ms.sidebarAutoSettleKeepPullRequests,
            highlightNeeds: hl,
            resetAction: isScopedMod("sidebarAutoSettleKeepPullRequests")
              ? () => resetScopeSettings(this._targetScope, "sidebarAutoSettleKeepPullRequests")
              : null,
          }
        )
      );
    }

    const graceOpts = [3, 5, 10, 30, 60, 120, 300];
    const stepGrace = (cur: number, dir: number): number => {
      const i = graceOpts.indexOf(cur);
      const idx = i === -1 ? graceOpts.indexOf(10) : i;
      return graceOpts[Math.max(0, Math.min(graceOpts.length - 1, idx + dir))];
    };

    const memoryRows: Element[] = [];
    if (showKey("unloadSettledWhenIdle")) {
      memoryRows.push(
        this.row(
          c,
          "set-mem-unload",
          t("settings.memUnloadTitle"),
          t("settings.memUnloadDesc"),
          zedSwitch(
            c,
            "set-mem-unload",
            Boolean(ms.unloadSettledWhenIdle),
            () => updateScopeSettings(this._targetScope, { unloadSettledWhenIdle: !ms.unloadSettledWhenIdle }),
            { label: t("settings.memUnloadTitle") }
          ),
          {
            scopeKey: "unloadSettledWhenIdle",
            modified: isScopedMod("unloadSettledWhenIdle"),
            dimOff: !ms.unloadSettledWhenIdle,
            highlightNeeds: hl,
            resetAction: isScopedMod("unloadSettledWhenIdle")
              ? () => resetScopeSettings(this._targetScope, "unloadSettledWhenIdle")
              : null,
          }
        )
      );
    }
    if (showKey("unloadGraceSeconds")) {
      memoryRows.push(
        this.row(
          c,
          "set-mem-grace",
          t("settings.memGraceTitle"),
          t("settings.memGraceDesc"),
          zedStepper(
            c,
            "set-mem-grace",
            `${ms.unloadGraceSeconds}s`,
            () => updateScopeSettings(this._targetScope, { unloadGraceSeconds: stepGrace(ms.unloadGraceSeconds, -1) }),
            () => updateScopeSettings(this._targetScope, { unloadGraceSeconds: stepGrace(ms.unloadGraceSeconds, 1) }),
            70
          ),
          {
            scopeKey: "unloadGraceSeconds",
            modified: isScopedMod("unloadGraceSeconds"),
            highlightNeeds: hl,
            resetAction: isScopedMod("unloadGraceSeconds")
              ? () => resetScopeSettings(this._targetScope, "unloadGraceSeconds")
              : null,
          }
        )
      );
    }
    if (showKey("unloadSnoozedWhenIdle")) {
      memoryRows.push(
        this.row(
          c,
          "set-mem-snz",
          t("settings.memSnzTitle"),
          t("settings.memSnzDesc"),
          zedSwitch(
            c,
            "set-mem-snz",
            Boolean(ms.unloadSnoozedWhenIdle),
            () => updateScopeSettings(this._targetScope, { unloadSnoozedWhenIdle: !ms.unloadSnoozedWhenIdle }),
            { label: t("settings.memSnzTitle") }
          ),
          {
            scopeKey: "unloadSnoozedWhenIdle",
            modified: isScopedMod("unloadSnoozedWhenIdle"),
            dimOff: !ms.unloadSnoozedWhenIdle,
            highlightNeeds: hl,
            resetAction: isScopedMod("unloadSnoozedWhenIdle")
              ? () => resetScopeSettings(this._targetScope, "unloadSnoozedWhenIdle")
              : null,
          }
        )
      );
    }
    if (showKey("autoResumeOnUnsettle")) {
      memoryRows.push(
        this.row(
          c,
          "set-mem-res",
          t("settings.memResTitle"),
          t("settings.memResDesc"),
          zedSwitch(
            c,
            "set-mem-res",
            ms.autoResumeOnUnsettle !== false,
            () =>
              updateScopeSettings(this._targetScope, { autoResumeOnUnsettle: !(ms.autoResumeOnUnsettle !== false) }),
            { label: t("settings.memResTitle") }
          ),
          {
            scopeKey: "autoResumeOnUnsettle",
            modified: isScopedMod("autoResumeOnUnsettle"),
            dimOff: ms.autoResumeOnUnsettle === false,
            highlightNeeds: hl,
            resetAction: isScopedMod("autoResumeOnUnsettle")
              ? () => resetScopeSettings(this._targetScope, "autoResumeOnUnsettle")
              : null,
          }
        )
      );
    }

    const snzPresetsVisible = showKey("snoozePresets");
    const snzWakeVisible = showKey("snoozeWakePolicy");
    const snzShowScopeUi = this.hasScopeSwitchUi();
    const snzTargetScope = inMachineScope ? this._targetScope : null;
    const snzHasOverride = inMachineScope && hasScopeOverride(this._targetScope, "snoozePresets");
    const snzOverrides = snzShowScopeUi && !inMachineScope ? this.getKeyScopeOverridesCached("snoozePresets") : [];
    const presets = (inMachineScope ? ms.snoozePresets : fleet.snoozePresets) || [];
    const wakePolicy = ms.snoozeWakePolicy === "on_escalation" ? "on_escalation" : "never";
    const removePreset = (idx: number) => {
      const next = presets.filter((_: SnoozePreset, i: number) => i !== idx);
      if (next.length > 0) updateScopeSettings(snzTargetScope, { snoozePresets: next });
    };
    const addQuickPreset = (p: SnoozePreset) => {
      if (presets.length >= 8) return;
      if (presets.some((x: SnoozePreset) => sameSnoozePreset(x, p))) return;
      const withId: SnoozePreset = p.id
        ? p
        : { ...p, id: p.kind === "after" ? `q-${p.minutes}m` : `q-${p.day}-${p.time}` };
      updateScopeSettings(snzTargetScope, { snoozePresets: [...presets, withId] });
    };

    const snzRight = h_flex()
      .gap(6)
      .items_center()
      .when(snzPresetsVisible, (el) =>
        el.child(zedPill(c, { label: `${presets.length}/8`, tone: "accent", size: "xs" }))
      )
      .when(snzHasOverride, (el) =>
        el.child(zedPill(c, { label: t("settings.scopeBadgeOverride"), tone: "accent", size: "xs" }))
      )
      .when(!snzHasOverride && snzShowScopeUi && !inMachineScope && snzOverrides.length > 0, (el) => {
        const first = snzOverrides[0];
        const lbl = snzOverrides.length === 1 ? first.label : `${first.label} +${snzOverrides.length - 1}`;
        return el.child(
          zedPill(c, {
            id: "set-jump-ov-snoozePresets",
            label: t("settings.scopeBadgeCustomOn", { host: lbl }),
            size: "xs",
            tone: "indigo",
            tooltip: t("settings.scopeCustomJumpTip", { host: lbl }),
            onClick: (_e, c2) => this.selectTargetScope(first.scope, c2),
          })
        );
      });

    const snoozeBody = v_flex().w_full().gap(0);
    if (snzWakeVisible) {
      snoozeBody.child(
        this.row(
          c,
          "set-snooze-wake-policy",
          t("settings.snoozeWakeTitle"),
          t("settings.snoozeWakeDesc"),
          zedSeg(
            c,
            "set-snooze-wake-policy",
            [
              { value: "never", label: t("settings.snoozeWakeNever") },
              { value: "on_escalation", label: t("settings.snoozeWakeOnEscalation") },
            ],
            wakePolicy,
            (v) => updateScopeSettings(this._targetScope, { snoozeWakePolicy: v })
          ),
          {
            scopeKey: "snoozeWakePolicy",
            modified: isScopedMod("snoozeWakePolicy"),
            highlightNeeds: hl,
            resetAction: isScopedMod("snoozeWakePolicy")
              ? () => resetScopeSettings(this._targetScope, "snoozeWakePolicy")
              : null,
          }
        )
      );
    }
    if (snzPresetsVisible) {
      snoozeBody
        .children(
          presets.map((p: SnoozePreset, idx: number) => {
            const item = formatSnoozePresetItem(p);
            const desc = p.kind === "after" ? `${p.minutes}m` : `${p.day} ${p.time}`;
            return h_flex()
              .w_full()
              .h(36)
              .px(14)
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
                    div()
                      .text_size(UI.fsControl)
                      .text_color(c.fg)
                      .child(item ? `${item.label} (${item.sub})` : desc)
                  )
              )
              .child(
                zedIconBtn(c, {
                  id: `snz-del-${idx}`,
                  icon: "x",
                  tip: t("snooze.removePreset"),
                  size: 24,
                  iconSize: 12,
                  onClick: () => removePreset(idx),
                })
              );
          })
        )
        .child(
          this.animatedReveal(
            "set-snz-quick-reveal",
            presets.length < 8 || snzHasOverride,
            zedDisclosureBody(presets.length < 8 || snzHasOverride, () =>
              h_flex()
                .w_full()
                .px(14)
                .py(9)
                .flex_wrap()
                .gap(6)
                .bg(c.chrome)
                .items_center()
                .justify_between()
                .child(
                  h_flex()
                    .flex_wrap()
                    .gap(6)
                    .when(presets.length < 8, (el) =>
                      el.children(
                        (
                          [
                            [t("snooze.quick15m"), { id: "q-15m", kind: "after", minutes: 15 }],
                            [t("snooze.quick30m"), { id: "q-30m", kind: "after", minutes: 30 }],
                            [t("snooze.quick2h"), { id: "q-2h", kind: "after", minutes: 120 }],
                            [t("snooze.quickToday21"), { id: "q-today-21", kind: "at", day: "today", time: "21:00" }],
                            [
                              t("snooze.quickTomorrow09"),
                              { id: "q-tom-09", kind: "at", day: "tomorrow", time: "09:00" },
                            ],
                          ] as Array<[string, SnoozePreset]>
                        ).map(([lbl, preset], i) =>
                          zedBtn(c, {
                            id: `snz-add-${i}`,
                            label: lbl,
                            size: "xs",
                            onClick: () => addQuickPreset(preset),
                          })
                        )
                      )
                    )
                )
                .when(!inMachineScope || snzHasOverride, (el) =>
                  el.child(
                    zedBtn(c, {
                      id: "snz-reset",
                      label: t("common.resetToDefault"),
                      icon: "rotate-ccw",
                      size: "xs",
                      onClick: () => resetScopeSettings(snzTargetScope, "snoozePresets"),
                    })
                  )
                )
            ),
            { duration: 180, opacityDuration: 150 }
          )
        );
    }

    const snoozeCard = this.bentoCard(c, {
      id: "set-card-snooze",
      icon: "alarm-clock",
      tone: "indigo",
      title: t("settings.cardSnoozeTitle"),
      subtitle: t("settings.cardSnoozeSub"),
      rightEl: snzRight,
      bodyEl: snoozeBody,
    });

    const out = v_flex().w_full().gap(12);
    if (scopeBanner) out.child(scopeBanner);
    if (offlineBanner) out.child(offlineBanner);
    if (!this._targetScope || !this.scopeOnlyOverrides) out.child(policyPresetCard);

    const autoCard =
      autoSettleRows.length > 0
        ? this.bentoCard(c, {
            id: "set-card-auto-settle",
            icon: "circle-check",
            tone: "indigo",
            title: t("settings.cardAutoSettleTitle"),
            subtitle: t("settings.cardAutoSettleSub"),
            bodyEl: v_flex().w_full().gap(0).children(autoSettleRows),
          })
        : null;
    const memCard =
      memoryRows.length > 0
        ? this.bentoCard(c, {
            id: "set-card-memory",
            icon: "moon",
            tone: "cyan",
            title: t("settings.cardMemoryTitle"),
            subtitle: t("settings.cardMemorySub"),
            bodyEl: v_flex().w_full().gap(0).children(memoryRows),
          })
        : null;

    const hoCfg = { ...DEFAULT_SESSION_HANDOFF, ...(ms.sessionHandoff || {}) };
    const updateHo = (patch: Record<string, any>) =>
      updateScopeSettings(this._targetScope, { sessionHandoff: { ...hoCfg, ...patch } });
    const hoCard = showKey("sessionHandoff")
      ? this.bentoCard(c, {
          id: "set-card-handoff",
          icon: "arrow-up-right",
          tone: "blue",
          title: t("settings.cardHandoffTitle"),
          subtitle: t("settings.cardHandoffSub"),
          bodyEl: v_flex()
            .w_full()
            .gap(0)
            .child(
              this.row(
                c,
                "set-ho-mode",
                t("settings.handoffMode"),
                null,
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
                {
                  scopeKey: "sessionHandoff",
                  modified: isScopedMod("sessionHandoff"),
                  highlightNeeds: hl,
                  resetAction: isScopedMod("sessionHandoff")
                    ? () => resetScopeSettings(this._targetScope, "sessionHandoff")
                    : null,
                }
              )
            )
            .child(
              this.row(
                c,
                "set-ho-disp",
                t("settings.handoffDisposition"),
                null,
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
                )
              )
            )
            .child(
              this.row(
                c,
                "set-ho-scope",
                t("settings.handoffCodeScope"),
                null,
                zedSeg(
                  c,
                  "set-ho-scope",
                  [
                    { value: "working_tree", label: t("settings.handoffScopeWorkingTreeShort") },
                    { value: "committed_only", label: t("settings.handoffScopeCommittedShort") },
                  ],
                  hoCfg.codeScope || "working_tree",
                  (v) => updateHo({ codeScope: v })
                )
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
                { dimOff: hoCfg.crossAgentFallback === false }
              )
            )
            .child(
              this.row(
                c,
                "set-ho-gitignored",
                t("settings.handoffGitignoredPolicy"),
                null,
                zedSeg(
                  c,
                  "set-ho-gitignored",
                  [
                    { value: "prompt", label: t("settings.handoffGitignoredPromptShort") },
                    { value: "exclude", label: t("settings.handoffGitignoredExcludeShort") },
                  ],
                  hoCfg.gitignoredPolicy || "prompt",
                  (v) => updateHo({ gitignoredPolicy: v })
                )
              )
            ),
        })
      : null;

    if (autoCard && memCard) out.child(this.bentoPair(autoCard, memCard));
    else if (autoCard) out.child(autoCard);
    else if (memCard) out.child(memCard);

    if (hoCard) out.child(hoCard);

    const showSnoozeCard = snzPresetsVisible || snzWakeVisible;
    if (showSnoozeCard) out.child(snoozeCard);
    return out;
  }

  renderStorageTab(c: ThemePalette, s: KeepSettingsData, cx: Context): Element {
    const hl = Boolean(s.uxHighlightNeedsYou);
    const ms = this.getScopeSettingsCached(this._targetScope);
    const fleet = this._rc?.fleet || getFleetSettings();
    const inMachineScope = Boolean(this._targetScope);
    const isRemote = Boolean(this.targetMachine);
    const machinesUi = this.getMachinesForScopeUi();
    const wc = ms.worktreeCleanup || DEFAULT_WORKTREE_CLEANUP;
    const baseWc = inMachineScope ? fleet.worktreeCleanup || DEFAULT_WORKTREE_CLEANUP : DEFAULT_WORKTREE_CLEANUP;
    const baseAction = inMachineScope ? fleet.settledThreadCleanupAction : DEFAULT_SETTINGS.settledThreadCleanupAction;
    const baseFetchMin = inMachineScope ? fleet.gitAutoFetchMinutes : DEFAULT_SETTINGS.gitAutoFetchMinutes;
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
    const updateWc = (patch: Record<string, any>) =>
      updateScopeSettings(this._targetScope, { worktreeCleanup: { ...wc, ...patch } });

    const settledDayOpts: Array<number | null> = [null, 0, 1, 3, 7, 14, 30];
    const afterDayOpts: Array<number | null> = [null, 1, 3, 7, 14, 30, 90];
    const stepList = <T>(list: T[], cur: T, dir: number): T => {
      const i = list.indexOf(cur);
      const idx = i === -1 ? 0 : i;
      return list[Math.max(0, Math.min(list.length - 1, idx + dir))];
    };
    const showKey = (key: string): boolean =>
      !(this._targetScope && this.scopeOnlyOverrides && !hasScopeOverride(this._targetScope, key));

    const scopeBanner = this.renderScopeBanner(c, STORAGE_OVERRIDE_KEYS);
    const offlineBanner = this.renderOfflineBanner(c);
    const extAlerts = this.renderExternalNeverAlerts(c);

    // Cleanup Card
    const wcModeModified = inMachineScope
      ? hasScopeOverride(this._targetScope, "worktreeCleanup.mode")
      : wc.mode !== baseWc.mode;
    const showModeRow = showKey("worktreeCleanup.mode");
    const triggerRows: Element[] = [];
    if (showKey("worktreeCleanup.worktreeOnDelete")) {
      const mod = inMachineScope
        ? hasScopeOverride(this._targetScope, "worktreeCleanup.worktreeOnDelete")
        : wc.worktreeOnDelete !== baseWc.worktreeOnDelete;
      triggerRows.push(
        this.row(
          c,
          "set-wc-del",
          t("settings.wcDelTitle"),
          t("settings.wcDelDesc"),
          zedSwitch(
            c,
            "set-wc-del",
            Boolean(wc.worktreeOnDelete),
            () => updateWc({ worktreeOnDelete: !wc.worktreeOnDelete }),
            { label: t("settings.wcDelTitle") }
          ),
          {
            scopeKey: "worktreeCleanup.worktreeOnDelete",
            modified: mod,
            dimOff: !wc.worktreeOnDelete,
            highlightNeeds: hl,
            resetAction: mod ? () => resetScopeSettings(this._targetScope, "worktreeCleanup.worktreeOnDelete") : null,
          }
        )
      );
    }
    if (showKey("worktreeCleanup.worktreeOnClose")) {
      const mod = inMachineScope
        ? hasScopeOverride(this._targetScope, "worktreeCleanup.worktreeOnClose")
        : wc.worktreeOnClose !== baseWc.worktreeOnClose;
      triggerRows.push(
        this.row(
          c,
          "set-wc-close",
          t("settings.wcCloseTitle"),
          t("settings.wcCloseDesc"),
          zedSwitch(
            c,
            "set-wc-close",
            Boolean(wc.worktreeOnClose),
            () => updateWc({ worktreeOnClose: !wc.worktreeOnClose }),
            { label: t("settings.wcCloseTitle") }
          ),
          {
            scopeKey: "worktreeCleanup.worktreeOnClose",
            modified: mod,
            dimOff: !wc.worktreeOnClose,
            highlightNeeds: hl,
            resetAction: mod ? () => resetScopeSettings(this._targetScope, "worktreeCleanup.worktreeOnClose") : null,
          }
        )
      );
    }
    if (showKey("worktreeCleanup.worktreeOnMerge")) {
      const mod = inMachineScope
        ? hasScopeOverride(this._targetScope, "worktreeCleanup.worktreeOnMerge")
        : wc.worktreeOnMerge !== baseWc.worktreeOnMerge;
      triggerRows.push(
        this.row(
          c,
          "set-wc-mrg",
          t("settings.wcMrgTitle"),
          t("settings.wcMrgDesc"),
          zedSwitch(
            c,
            "set-wc-mrg",
            Boolean(wc.worktreeOnMerge),
            () => updateWc({ worktreeOnMerge: !wc.worktreeOnMerge }),
            { label: t("settings.wcMrgTitle") }
          ),
          {
            scopeKey: "worktreeCleanup.worktreeOnMerge",
            modified: mod,
            dimOff: !wc.worktreeOnMerge,
            highlightNeeds: hl,
            resetAction: mod ? () => resetScopeSettings(this._targetScope, "worktreeCleanup.worktreeOnMerge") : null,
          }
        )
      );
    }
    if (showKey("worktreeCleanup.worktreeSettledAfterDays")) {
      const mod = inMachineScope
        ? hasScopeOverride(this._targetScope, "worktreeCleanup.worktreeSettledAfterDays")
        : wc.worktreeSettledAfterDays !== baseWc.worktreeSettledAfterDays;
      triggerRows.push(
        this.row(
          c,
          "set-wc-stld",
          t("settings.wcStldTitle"),
          t("settings.wcStldDesc"),
          zedStepper(
            c,
            "set-wc-stld",
            wc.worktreeSettledAfterDays == null
              ? t("common.off")
              : wc.worktreeSettledAfterDays === 0
                ? t("time.zeroDaysNow")
                : t("time.daysCount", { n: wc.worktreeSettledAfterDays }),
            () => updateWc({ worktreeSettledAfterDays: stepList(settledDayOpts, wc.worktreeSettledAfterDays, -1) }),
            () => updateWc({ worktreeSettledAfterDays: stepList(settledDayOpts, wc.worktreeSettledAfterDays, 1) })
          ),
          {
            scopeKey: "worktreeCleanup.worktreeSettledAfterDays",
            modified: mod,
            dimOff: wc.worktreeSettledAfterDays == null,
            highlightNeeds: hl,
            resetAction: mod
              ? () => resetScopeSettings(this._targetScope, "worktreeCleanup.worktreeSettledAfterDays")
              : null,
          }
        )
      );
    }
    if (showKey("worktreeCleanup.worktreeAfterDays")) {
      const mod = inMachineScope
        ? hasScopeOverride(this._targetScope, "worktreeCleanup.worktreeAfterDays")
        : wc.worktreeAfterDays !== baseWc.worktreeAfterDays;
      triggerRows.push(
        this.row(
          c,
          "set-wc-inact",
          t("settings.wcInactTitle"),
          t("settings.wcInactDesc"),
          zedStepper(
            c,
            "set-wc-inact",
            wc.worktreeAfterDays == null ? t("common.off") : t("time.daysCount", { n: wc.worktreeAfterDays }),
            () => updateWc({ worktreeAfterDays: stepList(afterDayOpts, wc.worktreeAfterDays, -1) }),
            () => updateWc({ worktreeAfterDays: stepList(afterDayOpts, wc.worktreeAfterDays, 1) })
          ),
          {
            scopeKey: "worktreeCleanup.worktreeAfterDays",
            modified: mod,
            dimOff: wc.worktreeAfterDays == null,
            highlightNeeds: hl,
            resetAction: mod ? () => resetScopeSettings(this._targetScope, "worktreeCleanup.worktreeAfterDays") : null,
          }
        )
      );
    }
    if (showKey("worktreeCleanup.worktreeUnchanged")) {
      const mod = inMachineScope
        ? hasScopeOverride(this._targetScope, "worktreeCleanup.worktreeUnchanged")
        : wc.worktreeUnchanged !== baseWc.worktreeUnchanged;
      triggerRows.push(
        this.row(
          c,
          "set-wc-unch",
          t("settings.wcUnchTitle"),
          t("settings.wcUnchDesc"),
          zedSwitch(
            c,
            "set-wc-unch",
            Boolean(wc.worktreeUnchanged),
            () => updateWc({ worktreeUnchanged: !wc.worktreeUnchanged }),
            { label: t("settings.wcUnchTitle") }
          ),
          {
            scopeKey: "worktreeCleanup.worktreeUnchanged",
            modified: mod,
            dimOff: !wc.worktreeUnchanged,
            highlightNeeds: hl,
            resetAction: mod ? () => resetScopeSettings(this._targetScope, "worktreeCleanup.worktreeUnchanged") : null,
          }
        )
      );
    }

    const safetyRows: Element[] = [];
    if (showKey("worktreeCleanup.worktreeKeepWhen")) {
      const mod = inMachineScope
        ? hasScopeOverride(this._targetScope, "worktreeCleanup.worktreeKeepWhen")
        : wc.worktreeKeepWhen !== baseWc.worktreeKeepWhen;
      const keepCtrl =
        wc.worktreeKeepWhen === "never"
          ? h_flex()
              .gap(6)
              .items_center()
              .child(zedPill(c, { label: t("settings.wcKeepNeverReadOnly"), tone: "error" }))
              .child(
                zedBtn(c, {
                  id: "wc-keep-safe-reset",
                  label: t("settings.restoreSafeProtection"),
                  size: "xs",
                  onClick: () => updateWc({ worktreeKeepWhen: "uncommitted-changes" }),
                })
              )
          : zedSeg(
              c,
              "wckeep",
              [
                { value: "any-local-files", label: t("settings.wcKeepAny") },
                { value: "uncommitted-changes", label: t("settings.wcKeepUncomm") },
                { value: "tracked-changes", label: t("settings.wcKeepTracked") },
              ],
              wc.worktreeKeepWhen || "uncommitted-changes",
              (v) => updateWc({ worktreeKeepWhen: v })
            );
      safetyRows.push(
        this.row(c, "set-wc-keep", t("settings.wcKeepTitle"), t("settings.wcKeepDesc"), keepCtrl, {
          scopeKey: "worktreeCleanup.worktreeKeepWhen",
          stacked: wc.worktreeKeepWhen !== "never",
          warn: wc.worktreeKeepWhen === "never",
          modified: mod,
          highlightNeeds: hl,
          resetAction: mod ? () => resetScopeSettings(this._targetScope, "worktreeCleanup.worktreeKeepWhen") : null,
        })
      );
    }
    if (showKey("settledThreadCleanupAction")) {
      const actionVal = ms.settledThreadCleanupAction || "delete_thread";
      const mod = inMachineScope
        ? hasScopeOverride(this._targetScope, "settledThreadCleanupAction") || actionVal !== baseAction
        : actionVal !== baseAction;
      safetyRows.push(
        this.row(
          c,
          "set-wc-act",
          t("settings.wcActTitle"),
          t("settings.wcActDesc"),
          zedSeg(
            c,
            "wcact",
            [
              { value: "delete_thread", label: t("settings.wcActDel") },
              { value: "archive_thread", label: t("settings.wcActArch") },
              { value: "worktree_only", label: t("settings.wcActWtOnly") },
            ],
            actionVal,
            (v) => updateScopeSettings(this._targetScope, { settledThreadCleanupAction: v })
          ),
          {
            scopeKey: "settledThreadCleanupAction",
            stacked: true,
            modified: mod,
            highlightNeeds: hl,
            resetAction: mod ? () => resetScopeSettings(this._targetScope, "settledThreadCleanupAction") : null,
          }
        )
      );
    }

    const showCleanupCard = showModeRow || triggerRows.length > 0 || safetyRows.length > 0;
    const machinesCount = this.getMachinesForScopeUi().length;
    const targetOffline = Boolean(
      this.targetMachine && getMachineHealth(this.targetMachine).known && !getMachineHealth(this.targetMachine).online
    );

    const cleanupBody = v_flex()
      .w_full()
      .gap(0)
      .when(showModeRow, (el) =>
        el.child(
          this.row(
            c,
            "set-wcmode",
            t("settings.wcModeTitle"),
            t("settings.wcModeDesc"),
            zedSeg(
              c,
              "wcmode",
              [
                { value: "custom", label: t("settings.wcCustom") },
                { value: "off", label: t("common.off") },
              ],
              wc.mode,
              (v) => {
                if (v === "off") updateWc({ ...OFF_WORKTREE_CLEANUP_DEFAULTS, mode: "off" });
                else updateWc({ ...DEFAULT_WORKTREE_CLEANUP, mode: "custom" });
              }
            ),
            {
              scopeKey: "worktreeCleanup.mode",
              modified: wcModeModified,
              highlightNeeds: hl,
              resetAction: wcModeModified ? () => resetScopeSettings(this._targetScope, "worktreeCleanup.mode") : null,
            }
          )
        )
      )
      .when(triggerRows.length > 0 || safetyRows.length > 0, (el) =>
        el.child(
          this.animatedReveal(
            "set-wc-custom-reveal",
            wc.mode === "custom" || Boolean(this._targetScope && this.scopeOnlyOverrides),
            zedDisclosureBody(wc.mode === "custom" || Boolean(this._targetScope && this.scopeOnlyOverrides), () =>
              this._bodyWidth >= 700 && triggerRows.length > 0 && safetyRows.length > 0
                ? h_flex()
                    .w_full()
                    .items_start()
                    .gap(0)
                    .child(
                      v_flex()
                        .flex_1()
                        .min_w(0)
                        .border_r(1)
                        .border_color(c.borderSubtle)
                        .child(
                          div()
                            .px(14)
                            .py(7)
                            .bg(c.chrome)
                            .border_b(1)
                            .border_color(c.borderSubtle)
                            .text_size(UI.fsMeta)
                            .font_semibold()
                            .text_color(c.dim)
                            .child(t("settings.subheadTriggers"))
                        )
                        .children(triggerRows)
                    )
                    .child(
                      v_flex()
                        .flex_1()
                        .min_w(0)
                        .child(
                          div()
                            .px(14)
                            .py(7)
                            .bg(c.chrome)
                            .border_b(1)
                            .border_color(c.borderSubtle)
                            .text_size(UI.fsMeta)
                            .font_semibold()
                            .text_color(c.dim)
                            .child(t("settings.subheadProtection"))
                        )
                        .children(safetyRows)
                    )
                : v_flex()
                    .w_full()
                    .when(triggerRows.length > 0, (sub) =>
                      sub
                        .child(
                          div()
                            .px(14)
                            .py(7)
                            .bg(c.chrome)
                            .border_b(1)
                            .border_color(c.borderSubtle)
                            .text_size(UI.fsMeta)
                            .font_semibold()
                            .text_color(c.dim)
                            .child(t("settings.subheadTriggers"))
                        )
                        .children(triggerRows)
                    )
                    .when(safetyRows.length > 0, (sub) =>
                      sub
                        .child(
                          div()
                            .px(14)
                            .py(7)
                            .bg(c.chrome)
                            .border_b(1)
                            .border_color(c.borderSubtle)
                            .text_size(UI.fsMeta)
                            .font_semibold()
                            .text_color(c.dim)
                            .child(t("settings.subheadProtection"))
                        )
                        .children(safetyRows)
                    )
            ),
            { duration: 220, opacityDuration: 170 }
          )
        )
      )
      .child(
        this.animatedReveal(
          "set-cleanup-last-reveal",
          Boolean(lastRun?.entries?.length),
          lastRun?.entries?.length
            ? v_flex()
                .w_full()
                .gap(0)
                .child(
                  div()
                    .px(14)
                    .py(7)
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
            : div(),
          { duration: 200, opacityDuration: 160 }
        )
      );

    const cleanupCard = showCleanupCard
      ? this.bentoCard(c, {
          id: "set-card-cleanup",
          icon: "trash",
          tone: "amber",
          title: t("settings.cardCleanupTitle"),
          subtitle: t("settings.cardCleanupSub"),
          rightEl: zedPill(c, {
            label: wc.mode === "custom" ? t("settings.cleanupActive") : t("common.off"),
            tone: wc.mode === "custom" ? "working" : "neutral",
            size: "xs",
          }),
          bodyEl: cleanupBody,
          footerEl: h_flex()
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
                  : !this._targetScope && machinesCount > 1
                    ? t("settings.cleanupBtnOnlineHosts")
                    : t("settings.cleanupBtn"),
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
                    await Promise.all(
                      targets.map((machineName) => runStorageCleanup({ force: true, machine: machineName }))
                    );
                    if (!isClosed()) c3.notify();
                  });
                },
              })
            ),
        })
      : null;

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
            zedInputField(c, inputRef, cx, { id: `${idPrefix}-input`, w: 196, hFull: true, px: 9, textSize: UI.fsSub })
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

    const pathsCard =
      pathsRows.length > 0
        ? this.bentoCard(c, {
            id: "set-card-paths-git",
            icon: "git-branch",
            tone: "amber",
            title: t("settings.cardPathsGitTitle"),
            subtitle: t("settings.cardPathsGitSub"),
            bodyEl: v_flex().w_full().gap(0).children(pathsRows),
          })
        : null;

    // Unified Project Exceptions Card (Cleanup + Fetch)
    const projScope =
      this._targetScope === null ? null : this._targetScope === LOCAL_SCOPE_ID ? null : this._targetScope;
    const allProjs = this.getAllProjectsCached(st);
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
    const pcCleanOffLabel = t("settings.pcCleanOff");
    const pcCustomLabel = t("settings.pcCustom");
    const pcFetchInheritLabel = t("settings.pcFetchInherit");
    const pcFetchOffLabel = t("settings.pcFetchOff");
    const projWarnNeverLabel = t("settings.projWarnNever");
    const projResetTip = t("settings.projReset");
    const cleanupModeOpts = [
      { value: "inherit", label: pcInheritLabel },
      { value: "off", label: pcCleanOffLabel },
      { value: "custom", label: pcCustomLabel },
    ];
    const fetchModeOpts = [
      { value: "inherit", label: pcFetchInheritLabel },
      { value: "off", label: pcFetchOffLabel },
      { value: "custom", label: pcCustomLabel },
    ];
    const hoProjModeOpts = [
      { value: "inherit", label: pcInheritLabel },
      { value: "custom", label: pcCustomLabel },
    ];

    const projCard = this.bentoCard(c, {
      id: "set-card-project-rules",
      icon: "folder-git",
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
                        .px(14)
                        .py(10)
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
                            .flex_none()
                            .gap(6)
                            .items_center()
                            .flex_wrap()
                            .child(
                              zedSeg(
                                c,
                                `pcmode-${idx}`,
                                cleanupModeOpts,
                                cMode,
                                (v) => {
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
                                },
                                { h: 28 }
                              )
                            )
                            .child(
                              zedSeg(
                                c,
                                `pc-fetch-mode-${idx}`,
                                fetchModeOpts,
                                fMode,
                                (v) => {
                                  if (v === "inherit") setPfRule(null);
                                  else if (v === "off") setPfRule({ mode: "off" });
                                  else setPfRule({ mode: "custom", minutes: fMin });
                                },
                                { h: 28 }
                              )
                            )
                            .child(
                              zedSeg(
                                c,
                                `pc-handoff-mode-${idx}`,
                                hoProjModeOpts,
                                hoProjMode,
                                (v) => {
                                  if (v === "inherit") setPhoRule(null);
                                  else setPhoRule({ ...DEFAULT_SESSION_HANDOFF, ...(pMs.sessionHandoff || {}) });
                                },
                                { h: 28 }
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
                                      })
                                  )
                                )
                              )
                              .child(
                                this.row(
                                  c,
                                  `pc-inact-${idx}`,
                                  t("settings.wcInactTitle"),
                                  null,
                                  zedStepper(
                                    c,
                                    `pc-inact-${idx}`,
                                    effC.worktreeAfterDays == null
                                      ? t("common.off")
                                      : t("time.daysCount", { n: effC.worktreeAfterDays }),
                                    () =>
                                      patchPc({
                                        worktreeAfterDays: stepList(afterDayOpts, effC.worktreeAfterDays, -1),
                                      }),
                                    () =>
                                      patchPc({
                                        worktreeAfterDays: stepList(afterDayOpts, effC.worktreeAfterDays, 1),
                                      })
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

    const out = v_flex().w_full().gap(12);
    if (scopeBanner) out.child(scopeBanner);
    if (offlineBanner) out.child(offlineBanner);
    for (const al of extAlerts) out.child(al);

    if (!cleanupCard && !pathsCard && this._targetScope && this.scopeOnlyOverrides) {
      out.child(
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
          )
      );
    } else {
      if (cleanupCard) out.child(cleanupCard);
      if (pathsCard) out.child(pathsCard);
    }

    if (!this._targetScope || !this.scopeOnlyOverrides) out.child(projCard);
    return out;
  }

  renderSystemTab(c: ThemePalette): Element {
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
          .px(14)
          .py(10)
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
                      `${t("settings.connectedCore", { ver: coreVer ? `hc ${coreVer}` : "local" })} · ${daemonStatusText}`,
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
            .px(14)
            .py(10)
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
      tone: "emerald",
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
              closeOverlay(props()?.overlay);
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

    // Grid lines are borders, which GPUI keeps at least one device pixel wide at any zoom; a
    // `gap(1)` over a colored backdrop rounds to nothing at zoom 0.5 on a 1x display.
    const gridCell = (cell: Element, colIdx: number) =>
      h_flex()
        .flex_1()
        .min_w(0)
        .when(colIdx > 0, (el) => el.border_l(1).border_color(c.border))
        .child(cell);
    const gridInner = v_flex()
      .w_full()
      .bg(c.border)
      .children(
        gridRows.map((rowItems, rowIdx) =>
          h_flex()
            .w_full()
            .when(rowIdx > 0, (el) => el.border_t(1).border_color(c.border))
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
                          .h(14)
                          .bg(c.accent)
                          .flex()
                          .items_center()
                          .justify_center()
                          .text_size(10)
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
              selectAgentHost,
              { h: 24 }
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
      icon: "cpu",
      tone: "emerald",
      title: t("settings.cardAgentsTitle"),
      subtitle: t("settings.cardAgentsSub"),
      rightEl: h_flex()
        .gap(6)
        .items_center()
        .child(statusBadge)
        .when(Boolean(hostSwitcher), (el) => el.child(hostSwitcher!)),
      bodyEl: agentsBody,
    });

    // Archived Card
    const st = getState();
    const archList = Object.values(st.sessions || {})
      .filter((m) => (m.shelf === "archived" || m.archivedAt != null) && !isTabPendingDeletion(m.id))
      .sort((a, b) => (b.archivedAt || 0) - (a.archivedAt || 0));

    const archivedCard = this.bentoCard(c, {
      id: "set-card-archived",
      icon: "archive",
      tone: "violet",
      title: t("settings.cardArchivedTitle"),
      subtitle: t("settings.cardArchivedSub"),
      rightEl: zedPill(c, { label: String(archList.length), tone: "neutral", size: "xs" }),
      bodyEl:
        archList.length === 0
          ? div().px(14).py(12).text_size(UI.fsControl).text_color(c.dim).child(t("settings.noArchived"))
          : v_flex()
              .w_full()
              .gap(0)
              .children(
                archList.map((m, idx) => {
                  const slashIdx = typeof m.id === "string" ? m.id.indexOf("/") : -1;
                  const mHost = m.snapshot?.machine ?? (slashIdx > 0 ? m.id.slice(0, slashIdx) : null);
                  const mHealth = getMachineHealth(mHost);
                  return h_flex()
                    .w_full()
                    .px(14)
                    .py(9)
                    .bg(idx % 2 === 1 ? c.rowAlt : "#00000000")
                    .border_b(1)
                    .border_color(c.borderSubtle)
                    .items_center()
                    .justify_between()
                    .gap(10)
                    .child(
                      v_flex()
                        .flex_1()
                        .min_w(0)
                        .gap(2)
                        .child(
                          flexTruncateText(m.title || m.id, {
                            size: UI.fsControl,
                            weight: "medium",
                            color: c.fg,
                            flex: false,
                          })
                        )
                        .child(
                          flexTruncateText(
                            [
                              mHost ? formatHostLabel(mHost) : null,
                              m.snapshot?.agent || "shell",
                              m.snapshot?.cwd,
                              t("settings.archivedAt", { age: formatRelativeAge(m.archivedAt) }),
                            ]
                              .filter(Boolean)
                              .join(" · "),
                            { size: UI.fsMeta, color: c.dim, flex: false }
                          )
                        )
                    )
                    .child(
                      h_flex()
                        .flex_none()
                        .items_center()
                        .gap(6)
                        .when(Boolean(mHost && !mHealth.online), (el) =>
                          el.child(zedPill(c, { label: t("projectHome.offline"), size: "xs", tone: "blocked" }))
                        )
                        .child(
                          zedBtn(c, {
                            id: `arch-rest-${m.id}`,
                            label: t("common.restore"),
                            size: "xs",
                            onClick: () => unarchiveThread(m.id),
                          })
                        )
                        .child(
                          zedBtn(c, {
                            id: `arch-del-${m.id}`,
                            label: t("common.delete"),
                            variant: "dangerGhost",
                            size: "xs",
                            onClick: () => deleteThread(m.id, true),
                          })
                        )
                    );
                })
              ),
    });

    const appKey = buildShortcutMap()("app.settings");
    const hostUtilityBar = h_flex()
      .id("set-host-utility-bar")
      .w_full()
      .px(14)
      .py(11)
      .bg(c.popover)
      .border_1()
      .border_color(c.borderSubtle)
      .items_center()
      .justify_between()
      .gap(10)
      .flex_wrap()
      .child(
        h_flex()
          .gap(10)
          .items_center()
          .child(this.sectionIcon(c, "monitor", "blue"))
          .child(
            v_flex()
              .gap(1)
              .child(div().text_size(UI.fsControl).font_semibold().text_color(c.fg).child(t("settings.cardHostTitle")))
              .child(div().text_size(UI.fsMeta).text_color(c.dim).child(t("settings.cardHostSub")))
          )
      )
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .flex_wrap()
          .child(
            zedBtn(c, {
              id: "set-host-look",
              label: t("settings.herdrLook"),
              icon: "arrow-up-right",
              size: "xs",
              onClick: () => {
                closeOverlay(props()?.overlay);
                run("app.settings", { section: "appearance" });
              },
            })
          )
          .child(
            zedBtn(c, {
              id: "set-host-alerts",
              label: t("settings.herdrAlerts"),
              icon: "arrow-up-right",
              size: "xs",
              onClick: () => {
                closeOverlay(props()?.overlay);
                run("app.settings", { section: "notifications" });
              },
            })
          )
          .child(
            zedBtn(c, {
              id: "set-m-manage-native",
              label: appKey ? t("settings.herdrAllWithKey", { key: appKey }) : t("settings.herdrAll"),
              icon: "arrow-up-right",
              variant: "primary",
              size: "xs",
              onClick: () => {
                closeOverlay(props()?.overlay);
                run("app.settings", {});
              },
            })
          )
      );

    return v_flex()
      .w_full()
      .gap(12)
      .child(this.bentoPair(machinesCard, agentsCard))
      .child(archivedCard)
      .child(hostUtilityBar);
  }

  render(cx: Context): Element {
    return withFrameSnapshot(() => {
      const c = C();
      if (this._keepLayoutRequired || !isKeepLayoutActive()) {
        setQaScopeMeta(this._scope, { busy: false });
        return renderKeepLayoutRequiredDialog(c, {
          id: "settings-keep-required",
          title: t("palette.settings"),
          focusHandle: this.handle,
          onClose: () => closeOverlay(props()?.overlay),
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

          let bodyEl: Element;
          if (this._tab === "display") bodyEl = this.renderDisplayTab(c, s);
          else if (this._tab === "automation") bodyEl = this.renderAutomationTab(c, s);
          else if (this._tab === "storage") bodyEl = this.renderStorageTab(c, s, cx);
          else bodyEl = this.renderSystemTab(c);

          const activeTabDef = SETTINGS_TABS.find((tb) => tb.id === this._tab) || SETTINGS_TABS[0];
          const showScopeSwitcher = this._tab === "automation" || this._tab === "storage";
          const scopeEl = showScopeSwitcher ? this.renderScopeSwitcher(c) : null;
          const ddMenu = showScopeSwitcher ? this.renderScopeDropdownMenu(c) : null;
          const anyMachineBusy = Object.values(this.machineBusy || {}).some(Boolean);
          setQaScopeMeta(this._scope, {
            busy: Boolean(anyMachineBusy || this._agentProbeInFlight || this._rc?.state?.cleanupRunning),
          });

          return zedDialogFrame(c, {
            id: "keep-settings-card",
            width: 940,
            height: 640,
            onClose: () => closeOverlay(props()?.overlay),
            focusHandle: this.handle,
            onKeyDown: (ev, c2) => {
              const nk = normalizeKey(ev);
              if (nk.key === "escape" && nk.unmodified) {
                if (this.machineMenuOpen) {
                  this.machineMenuOpen = false;
                  c2?.stop_propagation?.();
                  (c2 || cx).notify();
                  return;
                }
                closeOverlay(props()?.overlay);
              }
            },
            // The chrome paints over the body so the scope menu can hang from its own control
            // (`top: 100%`) and still cover the body; a constant `top` from the dialog edge drifts
            // a device pixel from the control at fractional zooms. The body starts below the
            // measured chrome, which rounds to exactly the chrome's edge.
            child: v_flex()
              .relative()
              .size_full()
              .bg(c.chrome)
              .overflow_hidden()
              .child(
                zedScrollRegion(
                  div()
                    .flex_1()
                    .min_h(0)
                    .w_full()
                    .mt(measuredHeight(this._chromeH, "chrome", 85))
                    .bg(c.chrome)
                    .overflow_y_scrollbar()
                    .child(
                      div()
                        .id(`set-body-inner-${this._tab}`)
                        .w_full()
                        .p(16)
                        .on_size_change((sz, c2) => {
                          if (this._closed || !sz) return;
                          const zoom = hostZoom();
                          const nextW = Math.ceil(sz.width / zoom);
                          if (nextW > 0 && Math.abs(nextW - this._bodyWidth) >= 24) {
                            this._bodyWidth = nextW;
                            c2?.notify?.();
                          }
                        })
                        .child(bodyEl)
                    ),
                  `set-body-scroll-${this._tab}`,
                  this.tabScrolls[this._tab],
                  { trackScroll: true }
                )
              )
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
                      icon: "settings",
                      title: t(activeTabDef.labelKey),
                      rightEl: shortcut("mod.open:keep-settings")
                        ? div()
                            .px(12)
                            .child(zedKbd(c, shortcut("mod.open:keep-settings")))
                        : null,
                      onClose: () => closeOverlay(props()?.overlay),
                      closeId: "set-close-btn",
                    })
                  )
                  .child(
                    h_flex()
                      .w_full()
                      .px(16)
                      .py(8)
                      .bg(c.chrome)
                      .border_b(1)
                      .border_color(c.borderSubtle)
                      .items_center()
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
                                  .px(11)
                                  .py(6)
                                  .gap(6)
                                  .bg(on ? c.selected : "#00000000")
                                  .border_b(2)
                                  .border_color(on ? c.accent : "#00000000")
                                  .items_center()
                                  .hover((sh) => {
                                    if (!on) sh.bg(c.hover);
                                  })
                                  .child(
                                    svg(I(item.icon))
                                      .w(14)
                                      .h(14)
                                      .flex_none()
                                      .text_color(on ? c.accentText : c.muted)
                                  )
                                  .child(
                                    div()
                                      .text_size(UI.fsControl)
                                      .font_weight(on ? 600 : 500)
                                      .text_color(on ? c.fg : c.muted)
                                      .child(t(item.labelKey))
                                  ),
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
                                    this.machineMenuOpen = false;
                                    this._tab = item.id;
                                    if (item.id === "system") {
                                      this._scope?.spawn(async (c3, isClosed) => {
                                        await refreshMachinesList();
                                        if (!this.agentsLoaded) await this.refreshAgentsCheck();
                                        if (!isClosed()) c3.notify();
                                      });
                                    }
                                    c2.notify();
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
              ),
          });
        } finally {
          this._rc = null;
        }
      });
    }, this._scope);
  }
}

export const view = (scope: ViewScope) => new KeepSettings(scope);
