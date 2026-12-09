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
  AGENT_DEFS,
  renderAgentIcon,
  DEFAULT_SETTINGS,
  DEFAULT_WORKTREE_CLEANUP,
  OFF_WORKTREE_CLEANUP_DEFAULTS,
  anyCleanupRuleActive,
  resolveCleanupRule,
  projectOverrideKeyForProject,
  getAllProjects,
  isTabPendingDeletion,
  normalizeMachineKey,
  getMachineHealth,
  formatHostLabel,
  getSettings,
  getMachineSettings,
  hasMachineOverride,
  updateSettings as _updateSettings,
  updateMachineSettings as _updateMachineSettings,
  projectCleanupFieldPatch,
  resetSettingKey as _resetSettingKey,
  resetMachineSettings as _resetMachineSettings,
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
  zedRailRow,
  zedPill,
  zedKbd,
  zedColHead,
  zedDlgHead,
  zedDialogFrame,
  zedSwitch,
  zedSeg,
  zedStepper,
  t,
  createViewScope,
  normalizeKey,
  trackInputFocus,
  isInputFocused,
  flexTruncateText,
  getActiveLocale,
  getLanguageSetting,
  detectSystemLocale,
  isKeepLayoutActive,
  renderKeepLayoutRequiredDialog,
} from "../../src/keep_core.ts";

const updateSettings: typeof _updateSettings = (...args) => {
  if (!isKeepLayoutActive()) return undefined as any;
  return _updateSettings(...args);
};
const updateMachineSettings: typeof _updateMachineSettings = (...args) => {
  if (!isKeepLayoutActive()) return undefined as any;
  return _updateMachineSettings(...args);
};
const resetSettingKey: typeof _resetSettingKey = (...args) => {
  if (!isKeepLayoutActive()) return undefined as any;
  return _resetSettingKey(...args);
};
const resetMachineSettings: typeof _resetMachineSettings = (...args) => {
  if (!isKeepLayoutActive()) return undefined as any;
  return _resetMachineSettings(...args);
};

const LOCAL_NAV_ITEMS = [
  { id: "general", labelKey: "settings.navGeneral", icon: "sidebar" },
  { id: "threads", labelKey: "settings.navThreads", icon: "alarm-clock" },
  { id: "archived", labelKey: "settings.navArchived", icon: "archive" },
];

const MACHINE_NAV_ITEMS = [
  { id: "storage", labelKey: "settings.navStorage", icon: "hard-drive" },
  { id: "memory", labelKey: "settings.navMemory", icon: "cpu" },
  { id: "machines", labelKey: "settings.navMachines", icon: "server" },
  { id: "agents", labelKey: "settings.navAgents", icon: "sparkles" },
];

const NAV_ITEMS = [...LOCAL_NAV_ITEMS, ...MACHINE_NAV_ITEMS];

interface BrowsingLocMeta {
  key: string;
  inputRef: InputState;
  title: string;
}

export default class KeepSettings extends View {
  _closed!: boolean;
  _keepLayoutRequired!: boolean;
  _locSyncPending!: boolean;
  _locLocale!: Locale;
  tab!: string;
  agentsInfo!: Array<{ installed?: boolean } & Record<string, any>>;
  agentsLoaded!: boolean;
  cliAgentSet!: Set<string>;
  targetMachine!: string | null;
  agentMachine!: string | null;
  machineNotice!: string | null;
  machineBusy!: Record<string, boolean>;
  confirmRmMachine!: string | null;
  copiedLogin!: string | null;
  copiedKeepdPrompt!: string | null;
  _syncingLocInputs!: boolean;
  _pendingLocEdits!: Map<string, { targetMachine: string | null; value: string; cancel: () => void }>;
  _mkLocInput!: (key: string, placeholder: string, val?: string) => InputState;
  projectsDirInput!: InputState;
  worktreeDirInput!: InputState;
  scratchDirInput!: InputState;
  _scope!: ViewScope | null;
  browsingLoc!: BrowsingLocMeta | null;
  browser!: FolderBrowserController;
  handle!: FocusHandle;
  _revealH!: Record<string, number>;
  navScroll!: ScrollHandle | null;
  tabScrolls!: Record<string, ScrollHandle>;

  init(_props: Record<string, any> | undefined, cx: AsyncContext): void {
    this._closed = false;
    this._pendingLocEdits = new Map();
    if (!isKeepLayoutActive()) {
      this._keepLayoutRequired = true;
      this._scope = null;
      this.navScroll = null;
      this.tabScrolls = {};
      this.handle = cx.focus_handle();
      this.handle.focus();
      return;
    }
    this._keepLayoutRequired = false;
    this._locSyncPending = false;
    this._locLocale = getActiveLocale();
    const p = props() || {};
    this.tab = p.tab || "general";
    this.agentsInfo = [];
    this.agentsLoaded = false;
    this.cliAgentSet = new Set<string>();
    this.targetMachine = p.machine ?? null;
    this.agentMachine = this.targetMachine;
    this.machineNotice = null;
    this.machineBusy = {};
    this.confirmRmMachine = null;
    this.copiedLogin = null;
    this.copiedKeepdPrompt = null;
    this._syncingLocInputs = false;
    const initMs = getMachineSettings(this.targetMachine);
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
        updateMachineSettings(this.targetMachine, { [key]: inp.value().trim() });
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
        const targetMachine = this.targetMachine ?? null;
        const value = inp.value().trim();
        this.cancelPendingLocEdit(key);
        let cancel: (() => void) | null = null;
        const pendingEntry: { targetMachine: string | null; value: string; cancel: () => void } = {
          targetMachine,
          value,
          cancel: () => {},
        };
        cancel =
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
              updateMachineSettings(targetMachine, { [key]: value });
              if (!this._closed) this._scope?.notify?.();
            },
            c2
          ) ?? null;
        if (cancel) {
          pendingEntry.cancel = cancel;
          this._pendingLocEdits.set(key, pendingEntry);
        } else {
          updateMachineSettings(targetMachine, { [key]: value });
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
    this._scope = createViewScope(this, cx);
    this.browsingLoc = null;
    this.browser = new FolderBrowserController({ scope: this._scope });
    this.handle = cx.focus_handle();
    this._revealH = {};
    this.navScroll = ScrollHandle.new();
    this.tabScrolls = Object.fromEntries(NAV_ITEMS.map((item) => [item.id, ScrollHandle.new()]));
    this.browser.pathInput.on("submit", (_e, _c2) => {
      const target = this.browser.pathInput.value().trim() || "~";
      this._scope?.spawn(async (c3) => this.browser.navigate(target, c3));
    });
    this.handle.focus();
    if (!checking()) {
      this._scope.spawn(async (c2, isClosed) => {
        await detectSystemLocale();
        await readHerdrAppearance();
        if (isClosed() || !isKeepLayoutActive()) return;
        await refreshMachinesList();
        if (isClosed() || !isKeepLayoutActive()) return;
        await this.refreshAgentsCheck();
        if (!isClosed()) c2.notify();
      });
    }
  }

  syncLocationLocale(): void {
    if (this._closed) return;
    const loc = getActiveLocale();
    if (loc === this._locLocale) return;
    const old = this.projectsDirInput;
    const prevVal = old?.value?.() ?? getMachineSettings(this.targetMachine)?.projectsBaseDir ?? "";
    const wasFocused = isInputFocused(old);
    let next: InputState | null = null;
    try {
      next = this._mkLocInput("projectsBaseDir", t("settings.locProjectsPlaceholder"), prevVal);
    } catch {
      next?.release?.();
      return;
    }
    this.projectsDirInput = next;
    this._locLocale = loc;
    if (wasFocused) next.focus();
    old?.release();
  }

  syncLocationInputsForMachine(onlyKey: string | null = null): void {
    const ms = getMachineSettings(this.targetMachine);
    this._syncingLocInputs = true;
    try {
      if (!onlyKey || onlyKey === "projectsBaseDir") this.projectsDirInput?.set_value(ms.projectsBaseDir || "");
      if (!onlyKey || onlyKey === "worktreeBaseDir") this.worktreeDirInput?.set_value(ms.worktreeBaseDir || "");
      if (!onlyKey || onlyKey === "scratchBaseDir") this.scratchDirInput?.set_value(ms.scratchBaseDir || "");
    } finally {
      this._syncingLocInputs = false;
    }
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
      updateMachineSettings(entry.targetMachine, { [key]: entry.value });
    }
    notifyCx?.notify?.();
  }

  selectTargetMachine(machineName: string | null, cx: KeepCx | null = null): void {
    if (!isKeepLayoutActive()) {
      this.cancelPendingLocEdit();
      this._keepLayoutRequired = true;
      cx?.notify?.();
      return;
    }
    this.flushPendingLocEdits();
    this.targetMachine = machineName || null;
    this.browsingLoc = null;
    this.syncLocationInputsForMachine();
    if (this.tab === "agents") {
      this.agentsLoaded = false;
      this._scope?.spawn(async (c2, isClosed) => {
        await this.refreshAgentsCheck();
        if (!isClosed()) c2?.notify?.();
      });
    }
    cx?.notify?.();
  }

  async refreshAgentsCheck(): Promise<void> {
    if (!isKeepLayoutActive()) return;
    const reqMachine = this.targetMachine ?? null;
    if (reqMachine && !getMachineHealth(reqMachine).online) {
      this.agentsInfo = [];
      this.cliAgentSet = new Set<string>();
      this.agentMachine = reqMachine;
      this.agentsLoaded = true;
      return;
    }
    this.agentsLoaded = false;
    const [ka, probeRes] = await Promise.all([
      knownAgents({ on: reqMachine }).catch(() => []),
      probeMachineAgents(reqMachine).catch(() => null),
    ]);
    if (this._closed || !isKeepLayoutActive() || (this.targetMachine ?? null) !== reqMachine) return;
    this.agentsInfo = Array.isArray(ka) ? ka : [];
    const nextCli = new Set<string>();
    for (const k of probeRes?.agents || []) {
      const clean = String(k || "")
        .trim()
        .toLowerCase();
      if (clean) nextCli.add(clean);
    }
    this.cliAgentSet = nextCli;
    this.agentMachine = reqMachine;
    this.agentsLoaded = true;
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
    this.navScroll?.release?.();
    this.navScroll = null;
    for (const h of Object.values(this.tabScrolls || {})) {
      h?.release?.();
    }
    this.tabScrolls = {};
  }

  /**
   * Auto-measures natural inner height via on_size_change and natively transitions height & opacity.
   */
  animatedReveal(
    id: string,
    open: unknown,
    contentEl: Element,
    { duration = 200, opacityDuration = 160 }: { duration?: number; opacityDuration?: number } = {}
  ): Element {
    const isOpen = Boolean(open);
    const measured = Number(this._revealH?.[id] || 0);
    const inner = v_flex()
      .id(`${id}-inner`)
      .w_full()
      .flex_none()
      .on_size_change((sz, c2) => {
        if (this._closed || !sz) return;
        const zoom = Number(hostSettings?.()?.zoom) || 1;
        const nextH = Math.ceil(sz.height / zoom);
        const prevH = Number(this._revealH?.[id] || 0);
        if (nextH > 0 && Math.abs(nextH - prevH) >= 1) {
          this._revealH[id] = nextH;
          c2?.notify?.();
        }
      })
      .child(contentEl);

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
    else if (measured > 0) outer = outer.h(measured);
    return outer;
  }

  setLocationSetting(
    key: string,
    inputRef: InputState | null | undefined,
    val: string | null | undefined,
    cx: KeepCx | null = null
  ): void {
    this.cancelPendingLocEdit(key);
    const clean = String(val || "").trim();
    updateMachineSettings(this.targetMachine, { [key]: clean });
    this._syncingLocInputs = true;
    inputRef?.set_value(clean);
    this._syncingLocInputs = false;
    cx?.notify?.();
  }

  renderMachineScopeBar(
    c: ThemePalette,
    s: KeepSettingsData,
    { showOverrideBadge = true }: { showOverrideBadge?: boolean } = {}
  ): Element {
    const machineOpts = getMachineOptions();
    const isRemote = Boolean(this.targetMachine);
    const hasCustom = isRemote && hasMachineOverride(this.targetMachine, null, s);
    const targetHealth = getMachineHealth(this.targetMachine);

    return v_flex()
      .w_full()
      .gap(0)
      .child(
        h_flex()
          .w_full()
          .h(36)
          .px(12)
          .py(0)
          .bg(c.chrome)
          .items_center()
          .justify_between()
          .gap(10)
          .child(
            h_flex()
              .flex_1()
              .min_w(0)
              .h_full()
              .gap(10)
              .items_center()
              .child(
                div()
                  .text_size(UI.fsSub)
                  .font_semibold()
                  .text_color(c.dim)
                  .flex_none()
                  .child(t("settings.machineTarget"))
              )
              .child(
                h_flex()
                  .h_full()
                  .p(0)
                  .gap(0)
                  .items_center()
                  .children(
                    machineOpts.map((m) => {
                      const on = (this.targetMachine ?? null) === m.name;
                      const mHealth = getMachineHealth(m.name);
                      return h_flex()
                        .id(`set-scope-${m.name || "local"}`)
                        .h_full()
                        .px(10)
                        .gap(5)
                        .items_center()
                        .bg(on ? c.selected : c.chrome)
                        .border_b(on ? 2 : 0)
                        .border_color(c.accent)
                        .cursor_pointer()
                        .hover((sh) => {
                          if (!on) sh.bg(c.hover);
                        })
                        .on_click((_e, c2) => this.selectTargetMachine(m.name, c2))
                        .child(
                          svg(I(m.name ? "server" : "monitor"))
                            .w(13)
                            .h(13)
                            .text_color(on ? c.accentText : c.muted)
                        )
                        .child(
                          div()
                            .text_size(UI.fsControl)
                            .font_medium()
                            .text_color(on ? c.fg : m.name && !mHealth.online ? c.dim : c.muted)
                            .child(m.label)
                        )
                        .when(Boolean(m.name && !mHealth.online), (el) =>
                          el.child(div().w(5).h(5).rounded_full().bg(c.blocked))
                        );
                    })
                  )
              )
          )
          .when(showOverrideBadge && isRemote, (el) =>
            el.child(
              h_flex()
                .flex_none()
                .h_full()
                .gap(8)
                .items_center()
                .child(
                  zedPill(c, {
                    label: hasCustom ? t("settings.machineCustom") : t("settings.machineUsingDefault"),
                    tone: hasCustom ? "accent" : "neutral",
                  })
                )
                .when(hasCustom, (el2) =>
                  el2.child(
                    zedBtn(c, {
                      id: "set-scope-reset",
                      label: t("settings.machineReset"),
                      size: "xs",
                      flush: true,
                      onClick: (_e, c2) => {
                        this.cancelPendingLocEdit();
                        resetMachineSettings(this.targetMachine);
                        this.syncLocationInputsForMachine();
                        c2?.notify?.();
                      },
                    })
                  )
                )
            )
          )
      )
      .when(isRemote && targetHealth.known && !targetHealth.online, (el) =>
        el.child(
          h_flex()
            .id("set-scope-offline-notice")
            .w_full()
            .px(12)
            .py(6)
            .gap(6)
            .items_center()
            .bg(c.rowAlt)
            .child(svg(I("alert-circle")).w(12).h(12).flex_none().text_color(c.blocked))
            .child(
              flexTruncateText(t("settings.scopeMachineNoticeOffline", { host: formatHostLabel(this.targetMachine) }), {
                size: UI.fsMeta,
                color: c.muted,
              })
            )
        )
      );
  }

  row(
    c: ThemePalette,
    idPrefix: string,
    title: string,
    desc: string | null | undefined,
    control: Element,
    {
      resetAction = null,
      modified = false,
      dimOff = false,
      highlightNeeds = true,
      bg = null,
    }: {
      resetAction?: ((ev: ClickEvent, cx: Context) => void) | null;
      modified?: boolean;
      dimOff?: boolean;
      highlightNeeds?: boolean;
      bg?: Color | null;
    } = {}
  ): Element {
    const showReset = Boolean(resetAction);
    const railColor: Color = modified || showReset ? c.selRail : "#00000000";

    return div()
      .id(`${idPrefix}-row`)
      .opacity(highlightNeeds && dimOff ? 0.68 : 1)
      .transition("opacity", { duration: 150, easing: "ease-out" })
      .child(
        zedRailRow(c, {
          minH: 44,
          px: 12,
          py: 9,
          railColor,
          bg: bg || c.popover,
          child: h_flex()
            .w_full()
            .gap(12)
            .items_center()
            .justify_between()
            .child(
              v_flex()
                .flex_1()
                .min_w(0)
                .overflow_hidden()
                .gap(3)
                .child(flexTruncateText(title, { size: UI.fsBody, weight: "medium", color: c.fg, flex: false }))
                .when(Boolean(desc), (el) => el.child(div().text_size(UI.fsSub).text_color(c.dim).child(desc!)))
            )
            .child(
              h_flex()
                .flex_none()
                .gap(8)
                .items_center()
                .child(
                  div()
                    .id(`${idPrefix}-reset-slot`)
                    .w(26)
                    .h(26)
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
                            tip: t("common.resetToDefault"),
                            size: 26,
                            iconSize: 13,
                            onClick: resetAction!,
                          })
                        : svg(I("rotate-ccw")).w(13).h(13).text_color(c.muted)
                    )
                )
                .child(control)
            ),
        })
      );
  }

  renderGeneral(c: ThemePalette, s: KeepSettingsData, _cx: Context): Element {
    const hl = s.uxHighlightNeedsYou !== false;
    const appearance = getHerdrAppearance();

    return v_flex()
      .w_full()
      .gap(0)
      .child(zedColHead(c, t("settings.secAppearanceSidebar")))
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
            resetAction: getLanguageSetting() !== DEFAULT_SETTINGS.language ? () => resetSettingKey("language") : null,
          }
        )
      )
      .child(zedColHead(c, t("settings.scopeThreadsGlobal"), null, true))
      .child(
        this.row(
          c,
          "set-ux-attn",
          t("settings.attnTitle"),
          t("settings.attnDesc"),
          zedSwitch(c, "set-ux-attn", s.uxGroupAttention, () =>
            updateSettings({ uxGroupAttention: !s.uxGroupAttention })
          ),
          {
            modified: s.uxGroupAttention !== DEFAULT_SETTINGS.uxGroupAttention,
            dimOff: !s.uxGroupAttention,
            highlightNeeds: hl,
            resetAction:
              s.uxGroupAttention !== DEFAULT_SETTINGS.uxGroupAttention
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
          zedSwitch(c, "set-ux-hl", s.uxHighlightNeedsYou, () =>
            updateSettings({ uxHighlightNeedsYou: !s.uxHighlightNeedsYou })
          ),
          {
            modified: s.uxHighlightNeedsYou !== DEFAULT_SETTINGS.uxHighlightNeedsYou,
            dimOff: !s.uxHighlightNeedsYou,
            highlightNeeds: hl,
            resetAction:
              s.uxHighlightNeedsYou !== DEFAULT_SETTINGS.uxHighlightNeedsYou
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
            s.uxSelectionStyle,
            (v) => updateSettings({ uxSelectionStyle: v })
          ),
          {
            modified: s.uxSelectionStyle !== DEFAULT_SETTINGS.uxSelectionStyle,
            highlightNeeds: hl,
            resetAction:
              s.uxSelectionStyle !== DEFAULT_SETTINGS.uxSelectionStyle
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
          zedSwitch(c, "set-ux-cmp", s.uxCompactRows, () => updateSettings({ uxCompactRows: !s.uxCompactRows })),
          {
            modified: s.uxCompactRows !== DEFAULT_SETTINGS.uxCompactRows,
            dimOff: !s.uxCompactRows,
            highlightNeeds: hl,
            resetAction:
              s.uxCompactRows !== DEFAULT_SETTINGS.uxCompactRows ? () => resetSettingKey("uxCompactRows") : null,
          }
        )
      )
      .child(
        this.row(
          c,
          "set-ux-quiet",
          t("settings.quietTitle"),
          t("settings.quietDesc"),
          zedSwitch(c, "set-ux-quiet", s.uxQuietChrome, () => updateSettings({ uxQuietChrome: !s.uxQuietChrome })),
          {
            modified: s.uxQuietChrome !== DEFAULT_SETTINGS.uxQuietChrome,
            dimOff: !s.uxQuietChrome,
            highlightNeeds: hl,
            resetAction:
              s.uxQuietChrome !== DEFAULT_SETTINGS.uxQuietChrome ? () => resetSettingKey("uxQuietChrome") : null,
          }
        )
      )
      .child(
        this.row(
          c,
          "set-fav",
          t("settings.favTitle"),
          t("settings.favDesc"),
          zedSwitch(c, "set-fav", s.showRepoFavicons !== false, () =>
            updateSettings({ showRepoFavicons: !(s.showRepoFavicons !== false) })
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
          "set-filelinks",
          t("settings.fileLinksTitle"),
          t("settings.fileLinksDesc"),
          zedSwitch(c, "set-filelinks", s.openFileLinksInPanel !== false, () =>
            updateSettings({ openFileLinksInPanel: !(s.openFileLinksInPanel !== false) })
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
      .child(zedColHead(c, t("settings.secSidebar"), null, true))
      .child(
        this.row(
          c,
          "set-wshelf",
          t("settings.wshelfTitle"),
          t("settings.wshelfDesc"),
          zedSwitch(c, "set-wshelf", s.sidebarWorkingShelfEnabled, () =>
            updateSettings({ sidebarWorkingShelfEnabled: !s.sidebarWorkingShelfEnabled })
          ),
          {
            modified: s.sidebarWorkingShelfEnabled !== DEFAULT_SETTINGS.sidebarWorkingShelfEnabled,
            dimOff: !s.sidebarWorkingShelfEnabled,
            highlightNeeds: hl,
            resetAction:
              s.sidebarWorkingShelfEnabled !== DEFAULT_SETTINGS.sidebarWorkingShelfEnabled
                ? () => resetSettingKey("sidebarWorkingShelfEnabled")
                : null,
          }
        )
      )
      .child(
        this.row(
          c,
          "set-boring",
          t("settings.boringTitle"),
          t("settings.boringDesc"),
          zedSwitch(c, "set-boring", s.boringSidebarEnabled, () =>
            updateSettings({ boringSidebarEnabled: !s.boringSidebarEnabled })
          ),
          {
            modified: s.boringSidebarEnabled !== DEFAULT_SETTINGS.boringSidebarEnabled,
            dimOff: !s.boringSidebarEnabled,
            highlightNeeds: hl,
            resetAction:
              s.boringSidebarEnabled !== DEFAULT_SETTINGS.boringSidebarEnabled
                ? () => resetSettingKey("boringSidebarEnabled")
                : null,
          }
        )
      )
      .child(
        this.row(
          c,
          "set-ml",
          t("settings.mlTitle"),
          t("settings.mlDesc"),
          zedSwitch(c, "set-ml", s.boringSidebarMultilineRows, () =>
            updateSettings({ boringSidebarMultilineRows: !s.boringSidebarMultilineRows })
          ),
          {
            modified: s.boringSidebarMultilineRows !== DEFAULT_SETTINGS.boringSidebarMultilineRows,
            dimOff: !s.boringSidebarMultilineRows,
            highlightNeeds: hl,
            resetAction:
              s.boringSidebarMultilineRows !== DEFAULT_SETTINGS.boringSidebarMultilineRows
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
            s.sidebarProjectGroupingMode,
            (v) => updateSettings({ sidebarProjectGroupingMode: v })
          ),
          {
            modified: s.sidebarProjectGroupingMode !== DEFAULT_SETTINGS.sidebarProjectGroupingMode,
            highlightNeeds: hl,
            resetAction:
              s.sidebarProjectGroupingMode !== DEFAULT_SETTINGS.sidebarProjectGroupingMode
                ? () => resetSettingKey("sidebarProjectGroupingMode")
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
            s.sidebarThreadSortOrder,
            (v) => updateSettings({ sidebarThreadSortOrder: v })
          ),
          {
            modified: s.sidebarThreadSortOrder !== DEFAULT_SETTINGS.sidebarThreadSortOrder,
            highlightNeeds: hl,
            resetAction:
              s.sidebarThreadSortOrder !== DEFAULT_SETTINGS.sidebarThreadSortOrder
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
            s.timestampFormat,
            (v) => updateSettings({ timestampFormat: v })
          ),
          {
            modified: s.timestampFormat !== DEFAULT_SETTINGS.timestampFormat,
            highlightNeeds: hl,
            resetAction:
              s.timestampFormat !== DEFAULT_SETTINGS.timestampFormat ? () => resetSettingKey("timestampFormat") : null,
          }
        )
      )
      .child(zedColHead(c, t("settings.secConfirms"), null, true))
      .child(
        this.row(
          c,
          "set-cunpin",
          t("settings.cunpinTitle"),
          t("settings.cunpinDesc"),
          zedSwitch(c, "set-cunpin", s.confirmThreadUnpin, () =>
            updateSettings({ confirmThreadUnpin: !s.confirmThreadUnpin })
          ),
          {
            modified: s.confirmThreadUnpin !== DEFAULT_SETTINGS.confirmThreadUnpin,
            dimOff: !s.confirmThreadUnpin,
            highlightNeeds: hl,
            resetAction:
              s.confirmThreadUnpin !== DEFAULT_SETTINGS.confirmThreadUnpin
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
          zedSwitch(c, "set-carch", s.confirmThreadArchive, () =>
            updateSettings({ confirmThreadArchive: !s.confirmThreadArchive })
          ),
          {
            modified: s.confirmThreadArchive !== DEFAULT_SETTINGS.confirmThreadArchive,
            dimOff: !s.confirmThreadArchive,
            highlightNeeds: hl,
            resetAction:
              s.confirmThreadArchive !== DEFAULT_SETTINGS.confirmThreadArchive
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
          zedSwitch(c, "set-cdel", s.confirmThreadDelete, () =>
            updateSettings({ confirmThreadDelete: !s.confirmThreadDelete })
          ),
          {
            modified: s.confirmThreadDelete !== DEFAULT_SETTINGS.confirmThreadDelete,
            dimOff: !s.confirmThreadDelete,
            highlightNeeds: hl,
            resetAction:
              s.confirmThreadDelete !== DEFAULT_SETTINGS.confirmThreadDelete
                ? () => resetSettingKey("confirmThreadDelete")
                : null,
          }
        )
      )
      .child(zedColHead(c, t("settings.localPrefsNote"), null, true))
      .child(
        this.row(
          c,
          "set-reset-remembered",
          t("settings.resetRemembered"),
          t("settings.localPrefsNote"),
          zedBtn(c, {
            id: "set-reset-remembered-btn",
            label: t("settings.resetRemembered"),
            size: "xs",
            onClick: (_e, c2) => {
              resetRememberedLocalPrefs();
              c2?.notify?.();
            },
          })
        )
      );
  }

  renderThreads(c: ThemePalette, s: KeepSettingsData): Element {
    const hl = s.uxHighlightNeedsYou !== false;
    const ms = getMachineSettings(this.targetMachine, s);
    const isRemote = Boolean(this.targetMachine);
    const baseRef = DEFAULT_SETTINGS;
    const isAutoMod = (k: string): boolean =>
      isRemote ? hasMachineOverride(this.targetMachine, k, s) || ms[k] !== baseRef[k] : ms[k] !== DEFAULT_SETTINGS[k];
    const autoSteps: Array<number | null> = [null, 1, 3, 7, 14, 30, 60, 90];
    const autoIdx = autoSteps.indexOf(ms.sidebarAutoSettleAfterDays);
    const stepDays = (dir: number): void => {
      const cur = autoIdx === -1 ? 3 : autoIdx;
      const next = autoSteps[Math.max(0, Math.min(autoSteps.length - 1, cur + dir))];
      updateMachineSettings(this.targetMachine, { sidebarAutoSettleAfterDays: next });
    };

    const presets: SnoozePreset[] = s.snoozePresets || [];
    const addQuickPreset = (preset: SnoozePreset): void => {
      if (presets.length >= 8) return;
      updateSettings({ snoozePresets: [...presets, preset] });
    };
    const removePreset = (idx: number): void => {
      updateSettings({ snoozePresets: presets.filter((_, i) => i !== idx) });
    };

    return v_flex()
      .w_full()
      .gap(0)
      .child(this.renderMachineScopeBar(c, s))
      .child(zedColHead(c, t("settings.secAutoSettle")))
      .child(
        this.row(
          c,
          "set-automerge",
          t("settings.automergeTitle"),
          t("settings.automergeDesc"),
          zedSwitch(c, "set-automerge", ms.sidebarAutoSettleOnMerge, () =>
            updateMachineSettings(this.targetMachine, { sidebarAutoSettleOnMerge: !ms.sidebarAutoSettleOnMerge })
          ),
          {
            modified: isAutoMod("sidebarAutoSettleOnMerge"),
            dimOff: !ms.sidebarAutoSettleOnMerge,
            highlightNeeds: hl,
            resetAction: isAutoMod("sidebarAutoSettleOnMerge")
              ? () => resetMachineSettings(this.targetMachine, "sidebarAutoSettleOnMerge")
              : null,
          }
        )
      )
      .child(
        this.row(
          c,
          "set-as-days",
          t("settings.asDaysTitle"),
          t("settings.asDaysDesc"),
          zedStepper(
            c,
            "set-as",
            ms.sidebarAutoSettleAfterDays == null
              ? t("common.off")
              : t("time.daysCount", { n: ms.sidebarAutoSettleAfterDays }),
            () => stepDays(-1),
            () => stepDays(1)
          ),
          {
            modified: isAutoMod("sidebarAutoSettleAfterDays"),
            highlightNeeds: hl,
            resetAction: isAutoMod("sidebarAutoSettleAfterDays")
              ? () => resetMachineSettings(this.targetMachine, "sidebarAutoSettleAfterDays")
              : null,
          }
        )
      )
      .child(
        this.row(
          c,
          "set-keeppr",
          t("settings.keepPrTitle"),
          t("settings.keepPrDesc"),
          zedSwitch(c, "set-keeppr", ms.sidebarAutoSettleKeepPullRequests, () =>
            updateMachineSettings(this.targetMachine, {
              sidebarAutoSettleKeepPullRequests: !ms.sidebarAutoSettleKeepPullRequests,
            })
          ),
          {
            modified: isAutoMod("sidebarAutoSettleKeepPullRequests"),
            dimOff: !ms.sidebarAutoSettleKeepPullRequests,
            highlightNeeds: hl,
            resetAction: isAutoMod("sidebarAutoSettleKeepPullRequests")
              ? () => resetMachineSettings(this.targetMachine, "sidebarAutoSettleKeepPullRequests")
              : null,
          }
        )
      )
      .child(
        zedColHead(
          c,
          `${t("settings.secSnoozePresets", { count: presets.length })} · ${t("settings.scopeSnoozeGlobal")}`,
          div()
            .id("set-snz-reset")
            .cursor_pointer()
            .text_size(UI.fsMeta)
            .text_color(c.muted)
            .hover((sh) => sh.text_color(c.fg))
            .on_click(() => resetSettingKey("snoozePresets"))
            .child(t("common.resetDefaults")),
          true
        )
      )
      .children(
        presets.map((p, idx) => {
          const item = formatSnoozePresetItem(p, Date.now(), s.timestampFormat);
          const desc =
            p.kind === "after"
              ? t("snooze.afterMin", { n: p.minutes })
              : t("snooze.atDayTime", { day: p.day, time: p.time });
          return h_flex()
            .w_full()
            .h(36)
            .px(12)
            .bg(idx % 2 === 1 ? c.rowAlt : "#00000000")
            .items_center()
            .justify_between()
            .child(
              h_flex()
                .gap(8)
                .items_center()
                .child(svg(I("clock")).w(14).h(14).text_color(c.muted))
                .child(
                  div()
                    .text_size(UI.fsBody)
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
                iconSize: 13,
                onClick: () => removePreset(idx),
              })
            );
        })
      )
      .child(
        this.animatedReveal(
          "set-snz-quick-reveal",
          presets.length < 8,
          h_flex()
            .w_full()
            .px(12)
            .py(8)
            .flex_wrap()
            .gap(6)
            .bg(c.chrome)
            .children(
              (
                [
                  [t("snooze.quick15m"), { kind: "after", minutes: 15 }],
                  [t("snooze.quick30m"), { kind: "after", minutes: 30 }],
                  [t("snooze.quick2h"), { kind: "after", minutes: 120 }],
                  [t("snooze.quickToday21"), { kind: "at", day: "today", time: "21:00" }],
                  [t("snooze.quickTomorrow09"), { kind: "at", day: "tomorrow", time: "09:00" }],
                ] as Array<[string, SnoozePreset]>
              ).map(([lbl, preset], i) =>
                zedBtn(c, { id: `snz-add-${i}`, label: lbl, size: "xs", onClick: () => addQuickPreset(preset) })
              )
            ),
          { duration: 180, opacityDuration: 150 }
        )
      );
  }

  renderStorage(c: ThemePalette, s: KeepSettingsData, cx: Context): Element {
    const hl = s.uxHighlightNeedsYou !== false;
    const isRemote = Boolean(this.targetMachine);
    const ms = getMachineSettings(this.targetMachine, s);
    const wc = ms.worktreeCleanup || DEFAULT_WORKTREE_CLEANUP;
    const baseAction = DEFAULT_SETTINGS.settledThreadCleanupAction;
    const baseWc = DEFAULT_WORKTREE_CLEANUP;
    const st = getState();
    const cleanSlice = isRemote ? st.cleanupByMachine?.[normalizeMachineKey(this.targetMachine)] : st.cleanup;
    const lastRun = cleanSlice?.lastRun ?? null;
    const running = Boolean(cleanSlice?.running);
    const canCleanupNow = anyCleanupRuleActive(ms);
    const updateWc = (patch: Record<string, any>): KeepSettingsData =>
      updateMachineSettings(this.targetMachine, { worktreeCleanup: { ...wc, ...patch } });

    const projects = getAllProjects(st);
    const mkTarget = normalizeMachineKey(this.targetMachine);
    const projectItems = (overrides: Record<string, unknown>) => {
      const items: Array<{ ovKey: string; name: string; folder: string }> = [];
      const seen = new Set<string>();
      for (const pr of projects) {
        if (pr.isScratch || (pr.machine ?? null) !== (this.targetMachine ?? null) || !pr.folder) continue;
        const ovKey = projectOverrideKeyForProject(pr);
        if (!ovKey || seen.has(ovKey)) continue;
        seen.add(ovKey);
        items.push({ ovKey, name: pr.name || ovKey, folder: pr.folder });
      }
      for (const [key, rule] of Object.entries(overrides)) {
        if (seen.has(key) || !rule || typeof rule !== "object" || !key.startsWith(`${mkTarget}::`)) continue;
        const folder = key.slice(mkTarget.length + 2);
        const name = folder.split("/").filter(Boolean).pop() || folder;
        items.push({ ovKey: key, name, folder });
      }
      return items;
    };
    const fetchIntervalOptions = (minutes: number, allowOff: boolean) => {
      const values = allowOff ? [0, 5, 15, 30, 60] : [5, 15, 30, 60];
      if (!values.includes(minutes)) values.push(minutes);
      return values.map((n) => ({ value: String(n), label: n === 0 ? t("common.off") : t("time.min", { n }) }));
    };
    const fetchMinutes = ms.gitAutoFetchMinutes;
    const fetchModified =
      fetchMinutes !== DEFAULT_SETTINGS.gitAutoFetchMinutes ||
      (isRemote && hasMachineOverride(this.targetMachine, "gitAutoFetchMinutes", s));
    const fetchOverrides = ms.projectGitAutoFetchOverrides;
    const fetchProjects = projectItems(fetchOverrides);
    const setProjectFetch = (ovKey: string, rule: { mode: "off" } | { mode: "custom"; minutes: number } | null) =>
      updateMachineSettings(this.targetMachine, { projectGitAutoFetchOverrides: { [ovKey]: rule } });

    const settledDayOpts: Array<number | null> = [null, 0, 1, 3, 7, 14, 30];
    const afterDayOpts: Array<number | null> = [null, 1, 3, 7, 14, 30, 90];
    const stepList = <T>(list: T[], cur: T, dir: number): T => {
      const i = list.indexOf(cur);
      const idx = i === -1 ? 0 : i;
      return list[Math.max(0, Math.min(list.length - 1, idx + dir))];
    };

    const renderLocRow = ({
      idPrefix,
      key,
      title,
      desc,
      inputRef,
    }: {
      idPrefix: string;
      key: string;
      title: string;
      desc: string;
      inputRef: InputState;
    }): Element => {
      const curVal = String(ms[key] || "");
      const isMod = this.targetMachine ? hasMachineOverride(this.targetMachine, key, s) : Boolean(curVal);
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
              w: 196,
              hFull: true,
              px: 9,
              textSize: UI.fsSub,
            })
          )
          .child(
            zedBtn(c, {
              id: `${idPrefix}-pick`,
              label: this.targetMachine ? t("newProject.browseRemoteBtn") : t("settings.locPickBtn"),
              size: "sm",
              flush: true,
              onClick: (_e, c2) => {
                if (!isKeepLayoutActive()) {
                  this._keepLayoutRequired = true;
                  c2?.notify?.();
                  return;
                }
                const targetMachine = this.targetMachine ?? null;
                if (!targetMachine) {
                  this._scope?.spawn?.(async (c3) => {
                    const picked = await pickFolder({ prompt: t("settings.locPickPrompt") }).catch(() => null);
                    if (this._closed || !picked || !isKeepLayoutActive()) return;
                    if ((this.targetMachine ?? null) !== targetMachine) return;
                    this.setLocationSetting(key, inputRef, picked, c3);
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
          modified: isMod,
          highlightNeeds: hl,
          resetAction: isMod
            ? (_e, c2) => {
                if (this.targetMachine) {
                  this.cancelPendingLocEdit(key);
                  resetMachineSettings(this.targetMachine, key);
                  this.syncLocationInputsForMachine(key);
                  (c2 || cx)?.notify?.();
                } else {
                  this.setLocationSetting(key, inputRef, "", c2 || cx);
                }
              }
            : null,
        }
      );
    };

    return v_flex()
      .w_full()
      .gap(0)
      .child(this.renderMachineScopeBar(c, s))
      .child(zedColHead(c, t("settings.secLocations")))
      .child(
        renderLocRow({
          idPrefix: "set-loc-projects",
          key: "projectsBaseDir",
          title: t("settings.locProjectsTitle"),
          desc: t("settings.locProjectsDesc"),
          inputRef: this.projectsDirInput,
        })
      )
      .child(
        renderLocRow({
          idPrefix: "set-loc-worktrees",
          key: "worktreeBaseDir",
          title: t("settings.locWorktreesTitle"),
          desc: t("settings.locWorktreesDesc"),
          inputRef: this.worktreeDirInput,
        })
      )
      .child(
        renderLocRow({
          idPrefix: "set-loc-scratch",
          key: "scratchBaseDir",
          title: t("settings.locScratchTitle"),
          desc: t("settings.locScratchDesc"),
          inputRef: this.scratchDirInput,
        })
      )
      .child(zedColHead(c, t("settings.secStorage"), null, true))
      .child(
        this.row(
          c,
          "wc-mode",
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
            (v) => updateWc({ mode: v })
          ),
          {
            modified: wc.mode !== baseWc.mode,
            highlightNeeds: hl,
            resetAction: wc.mode !== baseWc.mode ? () => updateWc({ mode: baseWc.mode }) : null,
          }
        )
      )
      .child(
        this.animatedReveal(
          "set-wc-custom-reveal",
          wc.mode === "custom",
          v_flex()
            .w_full()
            .gap(0)
            .child(
              this.row(
                c,
                "wc-del",
                t("settings.wcDelTitle"),
                t("settings.wcDelDesc"),
                zedSwitch(c, "wc-del", wc.worktreeOnDelete, () => updateWc({ worktreeOnDelete: !wc.worktreeOnDelete })),
                {
                  modified: wc.worktreeOnDelete !== baseWc.worktreeOnDelete,
                  dimOff: !wc.worktreeOnDelete,
                  highlightNeeds: hl,
                  resetAction:
                    wc.worktreeOnDelete !== baseWc.worktreeOnDelete
                      ? () => updateWc({ worktreeOnDelete: baseWc.worktreeOnDelete })
                      : null,
                }
              )
            )
            .child(
              this.row(
                c,
                "wc-mrg",
                t("settings.wcMrgTitle"),
                t("settings.wcMrgDesc"),
                zedSwitch(c, "wc-mrg", wc.worktreeOnMerge, () => updateWc({ worktreeOnMerge: !wc.worktreeOnMerge })),
                {
                  modified: wc.worktreeOnMerge !== baseWc.worktreeOnMerge,
                  dimOff: !wc.worktreeOnMerge,
                  highlightNeeds: hl,
                  resetAction:
                    wc.worktreeOnMerge !== baseWc.worktreeOnMerge
                      ? () => updateWc({ worktreeOnMerge: baseWc.worktreeOnMerge })
                      : null,
                }
              )
            )
            .child(
              this.row(
                c,
                "wc-stld",
                t("settings.wcStldTitle"),
                t("settings.wcStldDesc"),
                zedStepper(
                  c,
                  "wc-stld",
                  wc.worktreeSettledAfterDays == null
                    ? t("common.off")
                    : wc.worktreeSettledAfterDays === 0
                      ? t("time.zeroDaysNow")
                      : t("time.daysCount", { n: wc.worktreeSettledAfterDays }),
                  () =>
                    updateWc({ worktreeSettledAfterDays: stepList(settledDayOpts, wc.worktreeSettledAfterDays, -1) }),
                  () =>
                    updateWc({ worktreeSettledAfterDays: stepList(settledDayOpts, wc.worktreeSettledAfterDays, 1) }),
                  76
                ),
                {
                  modified: wc.worktreeSettledAfterDays !== baseWc.worktreeSettledAfterDays,
                  highlightNeeds: hl,
                  resetAction:
                    wc.worktreeSettledAfterDays !== baseWc.worktreeSettledAfterDays
                      ? () => updateWc({ worktreeSettledAfterDays: baseWc.worktreeSettledAfterDays })
                      : null,
                }
              )
            )
            .child(
              this.row(
                c,
                "wc-inact",
                t("settings.wcInactTitle"),
                t("settings.wcInactDesc"),
                zedStepper(
                  c,
                  "wc-inact",
                  wc.worktreeAfterDays == null ? t("common.off") : t("time.daysCount", { n: wc.worktreeAfterDays }),
                  () => updateWc({ worktreeAfterDays: stepList(afterDayOpts, wc.worktreeAfterDays, -1) }),
                  () => updateWc({ worktreeAfterDays: stepList(afterDayOpts, wc.worktreeAfterDays, 1) }),
                  76
                ),
                {
                  modified: wc.worktreeAfterDays !== baseWc.worktreeAfterDays,
                  highlightNeeds: hl,
                  resetAction:
                    wc.worktreeAfterDays !== baseWc.worktreeAfterDays
                      ? () => updateWc({ worktreeAfterDays: baseWc.worktreeAfterDays })
                      : null,
                }
              )
            )
            .child(
              this.row(
                c,
                "wc-unch",
                t("settings.wcUnchTitle"),
                t("settings.wcUnchDesc"),
                zedSwitch(c, "wc-unch", wc.worktreeUnchanged, () =>
                  updateWc({ worktreeUnchanged: !wc.worktreeUnchanged })
                ),
                {
                  modified: wc.worktreeUnchanged !== baseWc.worktreeUnchanged,
                  dimOff: !wc.worktreeUnchanged,
                  highlightNeeds: hl,
                  resetAction:
                    wc.worktreeUnchanged !== baseWc.worktreeUnchanged
                      ? () => updateWc({ worktreeUnchanged: baseWc.worktreeUnchanged })
                      : null,
                }
              )
            )
            .child(
              wc.worktreeKeepWhen === "never"
                ? this.row(
                    c,
                    "wc-keep",
                    t("settings.wcKeepTitle"),
                    t("settings.wcKeepNeverReadOnly"),
                    zedBtn(c, {
                      id: "wc-keep-safe-reset",
                      label: t("settings.wcKeepUncomm"),
                      size: "xs",
                      onClick: () => updateWc({ worktreeKeepWhen: "uncommitted-changes" }),
                    }),
                    {
                      modified: true,
                      highlightNeeds: hl,
                      resetAction: () => updateWc({ worktreeKeepWhen: baseWc.worktreeKeepWhen }),
                    }
                  )
                : this.row(
                    c,
                    "wc-keep",
                    t("settings.wcKeepTitle"),
                    t("settings.wcKeepDesc"),
                    zedSeg(
                      c,
                      "wckeep",
                      [
                        { value: "any-local-files", label: t("settings.wcKeepAny") },
                        { value: "uncommitted-changes", label: t("settings.wcKeepUncomm") },
                        { value: "tracked-changes", label: t("settings.wcKeepTracked") },
                      ],
                      wc.worktreeKeepWhen,
                      (v) => updateWc({ worktreeKeepWhen: v })
                    ),
                    {
                      modified: wc.worktreeKeepWhen !== baseWc.worktreeKeepWhen,
                      highlightNeeds: hl,
                      resetAction:
                        wc.worktreeKeepWhen !== baseWc.worktreeKeepWhen
                          ? () => updateWc({ worktreeKeepWhen: baseWc.worktreeKeepWhen })
                          : null,
                    }
                  )
            )
            .child(
              this.row(
                c,
                "wc-act",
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
                  ms.settledThreadCleanupAction || "delete_thread",
                  (v) => updateMachineSettings(this.targetMachine, { settledThreadCleanupAction: v })
                ),
                {
                  modified:
                    (ms.settledThreadCleanupAction || "delete_thread") !== baseAction ||
                    (isRemote && hasMachineOverride(this.targetMachine, "settledThreadCleanupAction", s)),
                  highlightNeeds: hl,
                  resetAction:
                    (ms.settledThreadCleanupAction || "delete_thread") !== baseAction ||
                    (isRemote && hasMachineOverride(this.targetMachine, "settledThreadCleanupAction", s))
                      ? () => resetMachineSettings(this.targetMachine, "settledThreadCleanupAction")
                      : null,
                }
              )
            ),
          { duration: 220, opacityDuration: 170 }
        )
      )
      .child(
        (() => {
          const rawOverrides = ms.projectCleanupOverrides || {};
          const projItems = projectItems(rawOverrides);
          const setPcRule = (ovKey: string, nextRule: Record<string, any> | null): KeepSettingsData =>
            updateMachineSettings(this.targetMachine, { projectCleanupOverrides: { [ovKey]: nextRule } });

          return v_flex()
            .w_full()
            .gap(0)
            .child(zedColHead(c, t("settings.pcSection")))
            .when(projItems.length === 0, (el) =>
              el.child(div().px(12).py(10).text_size(UI.fsSub).text_color(c.dim).child(t("settings.pcEmpty")))
            )
            .children(
              projItems.map((proj, idx) => {
                const rawRule = rawOverrides[proj.ovKey];
                const ovMode =
                  !rawRule || rawRule.mode === "inherit" ? "inherit" : rawRule.mode === "off" ? "off" : "custom";
                const effRule =
                  ovMode === "custom"
                    ? resolveCleanupRule({ ...ms, projectCleanupOverrides: { [proj.ovKey]: rawRule } }, proj.ovKey)
                    : { ...OFF_WORKTREE_CLEANUP_DEFAULTS, ...wc, mode: "custom" };
                const patchPc = (patch: Record<string, any>): KeepSettingsData =>
                  setPcRule(proj.ovKey, projectCleanupFieldPatch(patch));
                return v_flex()
                  .w_full()
                  .gap(0)
                  .child(
                    this.row(
                      c,
                      `pc-mode-${idx}`,
                      proj.name,
                      proj.folder,
                      zedSeg(
                        c,
                        `pcmode-${idx}`,
                        [
                          { value: "inherit", label: t("settings.pcInherit") },
                          { value: "off", label: t("settings.pcOff") },
                          { value: "custom", label: t("settings.pcCustom") },
                        ],
                        ovMode,
                        (v) => {
                          if (v === "inherit") setPcRule(proj.ovKey, null);
                          else if (v === "off") setPcRule(proj.ovKey, { mode: "off" });
                          else {
                            const safeKeep =
                              wc.worktreeKeepWhen === "never" ? "uncommitted-changes" : wc.worktreeKeepWhen;
                            setPcRule(proj.ovKey, {
                              ...OFF_WORKTREE_CLEANUP_DEFAULTS,
                              ...wc,
                              mode: "custom",
                              worktreeKeepWhen: safeKeep,
                            });
                          }
                        }
                      ),
                      {
                        modified: ovMode !== "inherit",
                        highlightNeeds: hl,
                        resetAction: ovMode !== "inherit" ? () => setPcRule(proj.ovKey, null) : null,
                      }
                    )
                  )
                  .child(
                    this.animatedReveal(
                      `set-pc-reveal-${proj.ovKey}`,
                      ovMode === "custom",
                      v_flex()
                        .w_full()
                        .gap(0)
                        .child(
                          this.row(
                            c,
                            `pc-del-${idx}`,
                            t("settings.wcDelTitle"),
                            t("settings.wcDelDesc"),
                            zedSwitch(c, `pc-del-${idx}`, effRule.worktreeOnDelete, () =>
                              patchPc({ worktreeOnDelete: !effRule.worktreeOnDelete })
                            ),
                            { dimOff: !effRule.worktreeOnDelete }
                          )
                        )
                        .child(
                          this.row(
                            c,
                            `pc-mrg-${idx}`,
                            t("settings.wcMrgTitle"),
                            t("settings.wcMrgDesc"),
                            zedSwitch(c, `pc-mrg-${idx}`, effRule.worktreeOnMerge, () =>
                              patchPc({ worktreeOnMerge: !effRule.worktreeOnMerge })
                            ),
                            { dimOff: !effRule.worktreeOnMerge }
                          )
                        )
                        .child(
                          this.row(
                            c,
                            `pc-stld-${idx}`,
                            t("settings.wcStldTitle"),
                            t("settings.wcStldDesc"),
                            zedStepper(
                              c,
                              `pc-stld-${idx}`,
                              effRule.worktreeSettledAfterDays == null
                                ? t("common.off")
                                : effRule.worktreeSettledAfterDays === 0
                                  ? t("time.zeroDaysNow")
                                  : t("time.daysCount", { n: effRule.worktreeSettledAfterDays }),
                              () =>
                                patchPc({
                                  worktreeSettledAfterDays: stepList(
                                    settledDayOpts,
                                    effRule.worktreeSettledAfterDays,
                                    -1
                                  ),
                                }),
                              () =>
                                patchPc({
                                  worktreeSettledAfterDays: stepList(
                                    settledDayOpts,
                                    effRule.worktreeSettledAfterDays,
                                    1
                                  ),
                                }),
                              76
                            )
                          )
                        )
                        .child(
                          this.row(
                            c,
                            `pc-inact-${idx}`,
                            t("settings.wcInactTitle"),
                            t("settings.wcInactDesc"),
                            zedStepper(
                              c,
                              `pc-inact-${idx}`,
                              effRule.worktreeAfterDays == null
                                ? t("common.off")
                                : t("time.daysCount", { n: effRule.worktreeAfterDays }),
                              () =>
                                patchPc({ worktreeAfterDays: stepList(afterDayOpts, effRule.worktreeAfterDays, -1) }),
                              () =>
                                patchPc({ worktreeAfterDays: stepList(afterDayOpts, effRule.worktreeAfterDays, 1) }),
                              76
                            )
                          )
                        )
                        .child(
                          this.row(
                            c,
                            `pc-unch-${idx}`,
                            t("settings.wcUnchTitle"),
                            t("settings.wcUnchDesc"),
                            zedSwitch(c, `pc-unch-${idx}`, effRule.worktreeUnchanged, () =>
                              patchPc({ worktreeUnchanged: !effRule.worktreeUnchanged })
                            ),
                            { dimOff: !effRule.worktreeUnchanged }
                          )
                        )
                        .child(
                          effRule.worktreeKeepWhen === "never"
                            ? this.row(
                                c,
                                `pc-keep-${idx}`,
                                t("settings.wcKeepTitle"),
                                t("settings.wcKeepNeverReadOnly"),
                                zedBtn(c, {
                                  id: `pc-keep-safe-${idx}`,
                                  label: t("settings.wcKeepUncomm"),
                                  size: "xs",
                                  onClick: () => patchPc({ worktreeKeepWhen: "uncommitted-changes" }),
                                }),
                                { modified: true, highlightNeeds: hl }
                              )
                            : this.row(
                                c,
                                `pc-keep-${idx}`,
                                t("settings.wcKeepTitle"),
                                t("settings.wcKeepDesc"),
                                zedSeg(
                                  c,
                                  `pckeep-${idx}`,
                                  [
                                    { value: "any-local-files", label: t("settings.wcKeepAny") },
                                    { value: "uncommitted-changes", label: t("settings.wcKeepUncomm") },
                                    { value: "tracked-changes", label: t("settings.wcKeepTracked") },
                                  ],
                                  effRule.worktreeKeepWhen,
                                  (v) => patchPc({ worktreeKeepWhen: v })
                                )
                              )
                        ),
                      { duration: 220, opacityDuration: 170 }
                    )
                  );
              })
            );
        })()
      )
      .child(
        this.row(
          c,
          "git-auto-fetch",
          t("settings.gitAutoFetchTitle"),
          t("settings.gitAutoFetchDesc"),
          zedSeg(c, "git-auto-fetch", fetchIntervalOptions(fetchMinutes, true), String(fetchMinutes), (v) =>
            updateMachineSettings(this.targetMachine, { gitAutoFetchMinutes: Number(v) })
          ),
          {
            modified: fetchModified,
            highlightNeeds: hl,
            resetAction: fetchModified ? () => resetMachineSettings(this.targetMachine, "gitAutoFetchMinutes") : null,
          }
        )
      )
      .child(zedColHead(c, t("settings.pcFetchSection")))
      .when(fetchProjects.length === 0, (el) =>
        el.child(div().px(12).py(10).text_size(UI.fsSub).text_color(c.dim).child(t("settings.pcFetchEmpty")))
      )
      .children(
        fetchProjects.map((proj, idx) => {
          const rule = fetchOverrides[proj.ovKey];
          const mode = rule?.mode ?? "inherit";
          const minutes = rule?.mode === "custom" ? rule.minutes : fetchMinutes || DEFAULT_SETTINGS.gitAutoFetchMinutes;
          return v_flex()
            .w_full()
            .child(
              this.row(
                c,
                `pc-fetch-mode-${idx}`,
                proj.name,
                proj.folder,
                zedSeg(
                  c,
                  `pc-fetch-mode-${idx}`,
                  [
                    { value: "inherit", label: t("settings.pcInherit") },
                    { value: "off", label: t("settings.pcOff") },
                    { value: "custom", label: t("settings.pcCustom") },
                  ],
                  mode,
                  (v) => {
                    if (v === "inherit") setProjectFetch(proj.ovKey, null);
                    else if (v === "off") setProjectFetch(proj.ovKey, { mode: "off" });
                    else setProjectFetch(proj.ovKey, { mode: "custom", minutes });
                  }
                ),
                {
                  modified: mode !== "inherit",
                  highlightNeeds: hl,
                  resetAction: mode !== "inherit" ? () => setProjectFetch(proj.ovKey, null) : null,
                }
              )
            )
            .child(
              this.animatedReveal(
                `set-pc-fetch-reveal-${proj.ovKey}`,
                mode === "custom",
                this.row(
                  c,
                  `pc-fetch-interval-${idx}`,
                  t("settings.pcFetchInterval"),
                  null,
                  zedSeg(c, `pc-fetch-interval-${idx}`, fetchIntervalOptions(minutes, false), String(minutes), (v) =>
                    setProjectFetch(proj.ovKey, { mode: "custom", minutes: Number(v) })
                  )
                ),
                { duration: 220, opacityDuration: 170 }
              )
            );
        })
      )
      .child(
        h_flex()
          .w_full()
          .px(12)
          .py(9)
          .bg(c.chrome)
          .items_center()
          .justify_between()
          .gap(10)
          .child(
            v_flex()
              .flex_1()
              .gap(3)
              .min_w(0)
              .overflow_hidden()
              .child(div().text_size(UI.fsBody).font_semibold().text_color(c.fg).child(t("settings.cleanupRunTitle")))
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
                  { size: UI.fsSub, color: c.muted, flex: false }
                )
              )
          )
          .child(
            zedBtn(c, {
              id: "set-delete-now",
              label: running ? t("settings.cleanupRunning") : t("settings.cleanupBtn"),
              variant: running ? "default" : "primary",
              disabled:
                running ||
                !canCleanupNow ||
                Boolean(
                  this.targetMachine &&
                    getMachineHealth(this.targetMachine).known &&
                    !getMachineHealth(this.targetMachine).online
                ),
              minW: 96,
              onClick: (_e, c2) => {
                if (!isKeepLayoutActive()) {
                  this._keepLayoutRequired = true;
                  c2?.notify?.();
                  return;
                }
                if (running || !canCleanupNow) return;
                const targetMachine = this.targetMachine;
                this._scope?.spawn(async (c3, isClosed) => {
                  await runStorageCleanup({ force: true, machine: targetMachine });
                  if (!isClosed()) c3.notify();
                });
              },
            })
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
                .child(zedColHead(c, t("settings.secLastCleanup")))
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
                      .px(16)
                      .py(7)
                      .bg(idx % 2 === 1 ? c.rowAlt : "#00000000")
                      .justify_between()
                      .gap(10)
                      .text_size(UI.fsSub)
                      .child(flexTruncateText(en.title || en.tabId, { size: UI.fsSub, color: c.fg }))
                      .child(div().text_color(c.muted).flex_none().child(`${outLabel} (${en.reason})`));
                  })
                )
            : div(),
          { duration: 200, opacityDuration: 160 }
        )
      );
  }

  renderMemory(c: ThemePalette, s: KeepSettingsData): Element {
    const hl = s.uxHighlightNeedsYou !== false;
    const isRemote = Boolean(this.targetMachine);
    const ms = getMachineSettings(this.targetMachine, s);
    const baseRef = DEFAULT_SETTINGS;
    const isMemMod = (k: string): boolean =>
      isRemote ? hasMachineOverride(this.targetMachine, k, s) || ms[k] !== baseRef[k] : ms[k] !== DEFAULT_SETTINGS[k];
    const graceOpts = [1, 2, 3, 5, 10, 30, 60];
    const stepGrace = (dir: number): void => {
      const i = graceOpts.indexOf(ms.unloadGraceSeconds);
      const idx = i === -1 ? 4 : i;
      updateMachineSettings(this.targetMachine, {
        unloadGraceSeconds: graceOpts[Math.max(0, Math.min(graceOpts.length - 1, idx + dir))],
      });
    };

    return v_flex()
      .w_full()
      .gap(0)
      .child(this.renderMachineScopeBar(c, s))
      .child(zedColHead(c, t("settings.secMemory")))
      .child(
        this.row(
          c,
          "mem-unload",
          t("settings.memUnloadTitle"),
          t("settings.memUnloadDesc"),
          zedSwitch(c, "mem-unload", ms.unloadSettledWhenIdle, () =>
            updateMachineSettings(this.targetMachine, { unloadSettledWhenIdle: !ms.unloadSettledWhenIdle })
          ),
          {
            modified: isMemMod("unloadSettledWhenIdle"),
            dimOff: !ms.unloadSettledWhenIdle,
            highlightNeeds: hl,
            resetAction: isMemMod("unloadSettledWhenIdle")
              ? () => resetMachineSettings(this.targetMachine, "unloadSettledWhenIdle")
              : null,
          }
        )
      )
      .child(
        this.row(
          c,
          "mem-grace",
          t("settings.memGraceTitle"),
          t("settings.memGraceDesc"),
          zedStepper(
            c,
            "mem-g",
            t("time.secondsShort", { n: ms.unloadGraceSeconds }),
            () => stepGrace(-1),
            () => stepGrace(1),
            58
          ),
          {
            modified: isMemMod("unloadGraceSeconds"),
            highlightNeeds: hl,
            resetAction: isMemMod("unloadGraceSeconds")
              ? () => resetMachineSettings(this.targetMachine, "unloadGraceSeconds")
              : null,
          }
        )
      )
      .child(
        this.row(
          c,
          "mem-snz",
          t("settings.memSnzTitle"),
          t("settings.memSnzDesc"),
          zedSwitch(c, "mem-snz", ms.unloadSnoozedWhenIdle, () =>
            updateMachineSettings(this.targetMachine, { unloadSnoozedWhenIdle: !ms.unloadSnoozedWhenIdle })
          ),
          {
            modified: isMemMod("unloadSnoozedWhenIdle"),
            dimOff: !ms.unloadSnoozedWhenIdle,
            highlightNeeds: hl,
            resetAction: isMemMod("unloadSnoozedWhenIdle")
              ? () => resetMachineSettings(this.targetMachine, "unloadSnoozedWhenIdle")
              : null,
          }
        )
      )
      .child(
        this.row(
          c,
          "mem-res",
          t("settings.memResTitle"),
          t("settings.memResDesc"),
          zedSwitch(c, "mem-res", ms.autoResumeOnUnsettle, () =>
            updateMachineSettings(this.targetMachine, { autoResumeOnUnsettle: !ms.autoResumeOnUnsettle })
          ),
          {
            modified: isMemMod("autoResumeOnUnsettle"),
            dimOff: !ms.autoResumeOnUnsettle,
            highlightNeeds: hl,
            resetAction: isMemMod("autoResumeOnUnsettle")
              ? () => resetMachineSettings(this.targetMachine, "autoResumeOnUnsettle")
              : null,
          }
        )
      );
  }

  renderArchived(c: ThemePalette): Element {
    const st = getState();
    const list = Object.values(st.threads || {})
      .filter((m) => m.archivedAt != null && !isTabPendingDeletion(m.id))
      .sort((a, b) => (b.archivedAt || 0) - (a.archivedAt || 0));

    return v_flex()
      .w_full()
      .gap(0)
      .child(zedColHead(c, t("settings.secArchived", { count: list.length })))
      .when(list.length === 0, (el) =>
        el.child(div().px(12).py(12).text_size(UI.fsControl).text_color(c.dim).child(t("settings.noArchived")))
      )
      .children(
        list.map((m, idx) => {
          const slashIdx = typeof m.id === "string" ? m.id.indexOf("/") : -1;
          const mHost = m.snapshot?.machine ?? (slashIdx > 0 ? m.id.slice(0, slashIdx) : null);
          const mHealth = getMachineHealth(mHost);
          return h_flex()
            .w_full()
            .px(12)
            .py(9)
            .bg(idx % 2 === 1 ? c.rowAlt : "#00000000")
            .items_center()
            .justify_between()
            .gap(10)
            .child(
              v_flex()
                .flex_1()
                .min_w(0)
                .overflow_hidden()
                .gap(3)
                .child(
                  flexTruncateText(m.title || m.id, { size: UI.fsBody, weight: "medium", color: c.fg, flex: false })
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
                    { size: UI.fsSub, color: c.dim, flex: false }
                  )
                )
            )
            .child(
              h_flex()
                .flex_none()
                .items_center()
                .gap(8)
                .when(Boolean(mHost && !mHealth.online), (el) =>
                  el.child(zedPill(c, { label: t("projectHome.offline"), size: "xs", tone: "blocked" }))
                )
                .child(
                  zedBtn(c, {
                    id: `arch-rest-${m.id}`,
                    label: t("common.restore"),
                    size: "xs",
                    minW: 72,
                    onClick: () => unarchiveThread(m.id),
                  })
                )
                .child(
                  zedBtn(c, {
                    id: `arch-del-${m.id}`,
                    label: t("common.delete"),
                    variant: "dangerGhost",
                    size: "xs",
                    minW: 68,
                    onClick: () => deleteThread(m.id, true),
                  })
                )
            );
        })
      );
  }

  renderMachines(c: ThemePalette): Element {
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

    const stateLabel = (st: string): string => {
      if (st === "connected") return t("settings.machineStateConnected");
      if (st === "connecting") return t("settings.machineStateConnecting");
      if (st === "needs_login") return t("settings.machineStateNeedsLogin");
      if (st === "unreachable") return t("settings.machineStateUnreachable");
      if (st === "not_installed") return t("settings.machineStateNotInstalled");
      if (st === "offline") return t("settings.machineStateOffline");
      return String(st || "").replace(/_/g, " ");
    };

    return (
      v_flex()
        .w_full()
        .gap(0)
        .child(
          zedColHead(
            c,
            t("settings.secMachines"),
            zedBtn(c, {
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
            })
          )
        )
        // Local computer & herdr-keepd daemon status row
        .child(
          h_flex()
            .w_full()
            .px(12)
            .py(9)
            .items_center()
            .justify_between()
            .gap(8)
            .child(
              h_flex()
                .gap(8)
                .items_center()
                .min_w(0)
                .child(svg(I("monitor")).w(15).h(15).flex_none().text_color(c.muted))
                .child(
                  v_flex()
                    .flex_1()
                    .gap(2)
                    .min_w(0)
                    .overflow_hidden()
                    .child(div().text_size(UI.fsControl).font_medium().text_color(c.fg).child(localRowTitle))
                    .child(
                      flexTruncateText(
                        `${t("settings.connectedCore", { ver: coreVer ? `hc ${coreVer}` : "local" })} · ${t("daemon.statusLabel")}: ${daemonStatusText}`,
                        {
                          size: UI.fsSub,
                          color: dStatus.status === "incompatible" ? c.error || c.blocked : c.dim,
                          flex: false,
                        }
                      )
                    )
                )
            )
            .child(
              h_flex()
                .flex_none()
                .gap(6)
                .items_center()
                .when(dStatus.status !== "connected", (el) =>
                  el.child(
                    zedBtn(c, {
                      id: "set-daemon-reconnect",
                      label: t("daemon.reconnect"),
                      size: "xs",
                      minW: 78,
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
                .child(zedPill(c, { label: localPillLabel, tone: daemonTone, dot: true }))
            )
        )
        .when(remotes.length === 0, (el) =>
          el.child(
            div()
              .px(12)
              .py(10)
              .bg(c.rowAlt)
              .text_size(UI.fsControl)
              .text_color(c.dim)
              .child(t("settings.noRemoteMachines"))
          )
        )
        .children(
          remotes.map((m, idx) => {
            const peer = peerByName.get(m.name);
            const protoMismatch = Boolean(m.protocolMismatch || peer?.protocol_mismatch);
            const notInstalled = Boolean(
              m.daemonState === "not_installed" ||
                m.daemonErrorCode === "not_installed" ||
                peer?.state === "not_installed" ||
                peer?.error_code === "not_installed"
            );
            const peerState = peer?.state || m.daemonState || null;
            const peerUnreachable = Boolean(
              !protoMismatch &&
                !notInstalled &&
                peer &&
                (peerState === "unreachable" || peerState === "reconnecting" || peerState === "offline")
            );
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

            return v_flex()
              .w_full()
              .px(12)
              .py(9)
              .bg(idx % 2 === 0 ? c.rowAlt : "#00000000")
              .gap(6)
              .child(
                h_flex()
                  .items_center()
                  .justify_between()
                  .gap(10)
                  .child(
                    h_flex()
                      .gap(10)
                      .items_center()
                      .min_w(0)
                      .child(
                        svg(I("server"))
                          .w(16)
                          .h(16)
                          .text_color(isOnline ? c.accentText : c.muted)
                      )
                      .child(
                        v_flex()
                          .flex_1()
                          .gap(2)
                          .min_w(0)
                          .overflow_hidden()
                          .child(
                            flexTruncateText(m.name, { size: UI.fsControl, weight: "medium", color: c.fg, flex: false })
                          )
                          .child(
                            flexTruncateText(
                              `${m.target || "ssh"} · ${stateLabel(m.state || "offline")}${m.version ? ` · hc ${m.version}` : ""}${daemonSuffix}`,
                              { size: UI.fsSub, color: c.dim, flex: false }
                            )
                          )
                      )
                  )
                  .child(
                    h_flex()
                      .flex_none()
                      .gap(6)
                      .items_center()
                      .child(
                        zedPill(c, {
                          label: pillLabel,
                          tone,
                          dot: true,
                        })
                      )
                      .when(!askRm && !busy, (el) =>
                        el.child(
                          zedBtn(c, {
                            id: `set-m-rm-${m.name}`,
                            label: t("common.remove"),
                            size: "xs",
                            minW: 66,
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
                  h_flex()
                    .px(10)
                    .py(8)
                    .bg(c.blockedSurface)
                    .items_center()
                    .gap(8)
                    .child(
                      div()
                        .flex_1()
                        .min_w(0)
                        .text_size(UI.fsSub)
                        .text_color(c.blocked)
                        .child(t("daemon.peerIncompatible", { name: m.name, code: errCode }))
                    )
                )
              )
              .when(notInstalled && !protoMismatch, (el) =>
                el.child(
                  h_flex()
                    .px(10)
                    .py(8)
                    .bg(c.blockedSurface)
                    .items_center()
                    .justify_between()
                    .gap(8)
                    .child(
                      div()
                        .flex_1()
                        .min_w(0)
                        .text_size(UI.fsSub)
                        .text_color(c.blocked)
                        .child(t("daemon.peerNotInstalledHint", { name: m.name }))
                    )
                    .child(
                      zedBtn(c, {
                        id: `set-m-copy-keepd-${m.name}`,
                        label: this.copiedKeepdPrompt === m.name ? t("common.copied") : t("daemon.copyInstallPrompt"),
                        size: "xs",
                        minW: 96,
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
                  h_flex()
                    .px(10)
                    .py(8)
                    .bg(c.blockedSurface)
                    .items_center()
                    .gap(8)
                    .child(
                      div()
                        .flex_1()
                        .min_w(0)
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
              )
              .when(needsLogin, (el) =>
                el.child(
                  h_flex()
                    .px(10)
                    .py(8)
                    .bg(c.blockedSurface)
                    .items_center()
                    .justify_between()
                    .gap(8)
                    .child(
                      div()
                        .flex_1()
                        .min_w(0)
                        .text_size(UI.fsSub)
                        .text_color(c.blocked)
                        .child(t("settings.loginRequired", { cmd: loginCmd }))
                    )
                    .child(
                      zedBtn(c, {
                        id: `set-m-copy-${m.name}`,
                        label: this.copiedLogin === loginCmd ? t("common.copied") : t("common.copy"),
                        size: "xs",
                        minW: 58,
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
                                if (this.targetMachine === m.name) {
                                  this.cancelPendingLocEdit();
                                  this.targetMachine = null;
                                  this.syncLocationInputsForMachine();
                                }
                                delete this.machineBusy[m.name];
                                this.machineNotice = t("settings.removedMachineNotice", { name: m.name });
                                await refreshMachinesList();
                                if (!isClosed()) c2.notify();
                              });
                            },
                          })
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
              .py(6)
              .text_size(UI.fsMeta)
              .text_color(c.done)
              .child(this.machineNotice || ""),
            { duration: 180, opacityDuration: 150 }
          )
        )
        .child(
          h_flex()
            .px(12)
            .py(10)
            .gap(8)
            .child(
              zedBtn(c, {
                id: "set-m-add",
                label: t("settings.addMachine"),
                icon: "plus",
                variant: "primary",
                onClick: () => {
                  closeOverlay(props()?.overlay);
                  run("mod.open", { name: "machine-add" });
                },
              })
            )
            .child(
              zedBtn(c, {
                id: "set-m-manage-native",
                label: t("settings.manageHerdr"),
                onClick: () => {
                  closeOverlay(props()?.overlay);
                  run("app.settings", { section: "machines" });
                },
              })
            )
        )
    );
  }

  renderAgents(c: ThemePalette, s: KeepSettingsData): Element {
    const syncDesc = t("settings.agentSessionSync");
    const agentRows = [
      { key: "agy", name: "Antigravity", desc: syncDesc },
      { key: "claude", name: "Claude Code", desc: syncDesc },
      { key: "codex", name: "Codex", desc: syncDesc },
      { key: "omp", name: "oh-my-pi", desc: syncDesc },
      { key: "omo", name: "OmO", desc: syncDesc },
    ];
    return v_flex()
      .w_full()
      .gap(0)
      .child(this.renderMachineScopeBar(c, s, { showOverrideBadge: false }))
      .child(zedColHead(c, t("settings.secAgents")))
      .children(
        agentRows.map((h, idx) => {
          const found = this.agentsInfo.find((a) => {
            const raw = JSON.stringify(a).toLowerCase();
            return h.key === "agy" ? raw.includes("agy") || raw.includes("antigravity") : raw.includes(h.key);
          });
          const ok = Boolean((found && found.installed) || this.cliAgentSet?.has(h.key));
          const def = AGENT_DEFS[h.key];
          const statusLabel = !this.agentsLoaded
            ? t("settings.agentChecking")
            : ok
              ? t("settings.agentReady")
              : t("settings.agentNotFound");
          const statusTone = !this.agentsLoaded ? "neutral" : ok ? "done" : "error";
          return h_flex()
            .w_full()
            .px(12)
            .py(9)
            .bg(idx % 2 === 1 ? c.rowAlt : "#00000000")
            .items_center()
            .justify_between()
            .gap(10)
            .child(
              h_flex()
                .flex_1()
                .min_w(0)
                .gap(10)
                .items_center()
                .when(Boolean(def), (el) =>
                  el.child(
                    div()
                      .w(26)
                      .h(26)
                      .flex_none()
                      .bg(c.raised)
                      .flex()
                      .items_center()
                      .justify_center()
                      .child(renderAgentIcon(def, 16, { c }))
                  )
                )
                .child(
                  v_flex()
                    .flex_1()
                    .min_w(0)
                    .gap(3)
                    .child(flexTruncateText(h.name, { size: UI.fsBody, weight: "medium", color: c.fg, flex: false }))
                    .child(flexTruncateText(h.desc, { size: UI.fsSub, color: c.dim, flex: false }))
                )
            )
            .child(zedPill(c, { label: statusLabel, tone: statusTone }));
        })
      );
  }

  render(cx: Context): Element {
    const c = C();
    if (this._keepLayoutRequired || !isKeepLayoutActive()) {
      return renderKeepLayoutRequiredDialog(c, {
        id: "settings-keep-required",
        title: t("palette.settings"),
        focusHandle: this.handle,
        onClose: () => closeOverlay(props()?.overlay),
      });
    }
    const s = getSettings();
    const shortcut = buildShortcutMap();
    const activeLocale = getActiveLocale();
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

    let body: Element;
    if (this.tab === "general") body = this.renderGeneral(c, s, cx);
    else if (this.tab === "threads") body = this.renderThreads(c, s);
    else if (this.tab === "storage") body = this.renderStorage(c, s, cx);
    else if (this.tab === "memory") body = this.renderMemory(c, s);
    else if (this.tab === "machines") body = this.renderMachines(c);
    else if (this.tab === "archived") body = this.renderArchived(c);
    else body = this.renderAgents(c, s);

    const nativeLink = (id: string, icon: string, label: string, section: string | null): Element =>
      zedRailRow(c, {
        id,
        h: 28,
        px: 11,
        hoverBg: c.hover,
        onClick: () => {
          closeOverlay(props()?.overlay);
          run("app.settings", section ? { section } : {});
        },
        child: h_flex()
          .gap(9)
          .items_center()
          .child(svg(I(icon)).w(15).h(15).text_color(c.muted))
          .child(div().text_size(UI.fsSub).text_color(c.muted).child(label)),
      });

    const tabSummaryKeys: Record<string, string> = {
      general: "settings.summaryGeneral",
      threads: "settings.summaryThreads",
      storage: "settings.summaryStorage",
      memory: "settings.summaryMemory",
      machines: "settings.summaryMachines",
      archived: "settings.summaryArchived",
      agents: "settings.summaryAgents",
    };
    const showSummary = Boolean(s.uxGroupAttention);
    const activeNav = NAV_ITEMS.find((x) => x.id === this.tab);

    const renderNavRow = (item: { id: string; labelKey: string; icon: string }): Element => {
      const on = this.tab === item.id;
      return zedRailRow(c, {
        id: `set-nav-${item.id}`,
        h: UI.rowH,
        px: 14,
        railColor: on ? c.selRail : "#00000000",
        bg: on ? c.selected : "#00000000",
        hoverBg: on ? c.selected : c.hover,
        onClick: (_e, c2) => {
          if (!isKeepLayoutActive()) {
            this._keepLayoutRequired = true;
            c2.notify();
            return;
          }
          this.tab = item.id;
          if (item.id === "machines") {
            this._scope?.spawn(async (c3, isClosed) => {
              await refreshMachinesList();
              if (!isClosed()) c3.notify();
            });
          } else if (
            item.id === "agents" &&
            (!this.agentsLoaded || this.agentMachine !== (this.targetMachine ?? null))
          ) {
            this._scope?.spawn(async (c3, isClosed) => {
              await this.refreshAgentsCheck();
              if (!isClosed()) c3.notify();
            });
          } else {
            c2.notify();
          }
        },
        child: h_flex()
          .w_full()
          .gap(10)
          .items_center()
          .child(
            svg(I(item.icon))
              .w(16)
              .h(16)
              .flex_none()
              .text_color(on ? c.fg : c.muted)
          )
          .child(
            flexTruncateText(t(item.labelKey), { size: UI.fsControl, weight: "medium", color: on ? c.fg : c.muted })
          ),
      });
    };

    if (this.browsingLoc) {
      const locMeta = this.browsingLoc;
      return zedDialogFrame(c, {
        id: "keep-settings-card",
        width: 800,
        height: 560,
        onClose: () => {
          this.browsingLoc = null;
          this.handle.focus();
          cx.notify();
        },
        focusHandle: this.handle,
        onKeyDown: (ev, c2) => {
          const nk = normalizeKey(ev);
          if (nk.key === "escape" && nk.unmodified) {
            c2?.stop_propagation?.();
            this.browsingLoc = null;
            this.handle.focus();
            (c2 || cx).notify();
          }
        },
        child: this.browser.render(
          c,
          {
            onCancel: (c2) => {
              this.browsingLoc = null;
              this.handle.focus();
              (c2 || cx).notify();
            },
            onSelect: (chosen, c2) => {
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

    return zedDialogFrame(c, {
      id: "keep-settings-card",
      width: 800,
      height: 560,
      onClose: () => closeOverlay(props()?.overlay),
      focusHandle: this.handle,
      onKeyDown: (ev) => {
        const nk = normalizeKey(ev);
        if (nk.key === "escape" && nk.unmodified) closeOverlay(props()?.overlay);
      },
      child: v_flex()
        .size_full()
        .bg(c.popover)
        .overflow_hidden()
        .child(
          zedDlgHead(c, {
            icon: "settings",
            title: activeNav ? t(activeNav.labelKey) : t("sidebar.settings"),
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
            .flex_1()
            .min_h(0)
            .items_stretch()
            // Left Flush Settings Navigation Rail (borderless Monotone Step Bleed)
            .child(
              v_flex()
                .w(196)
                .flex_none()
                .h_full()
                .min_h(0)
                .bg(c.chrome)
                .justify_between()
                .child(
                  v_flex()
                    .id("set-nav-scroll")
                    .flex_1()
                    .min_h(0)
                    .overflow_y_scrollbar()
                    .when(Boolean(this.navScroll), (el) => el.track_scroll(this.navScroll!))
                    .py(8)
                    .gap(0)
                    .child(
                      div()
                        .px(14)
                        .pt(4)
                        .pb(6)
                        .text_size(UI.fsMeta)
                        .font_semibold()
                        .text_color(c.dim)
                        .child(t("settings.groupLocal"))
                    )
                    .children(LOCAL_NAV_ITEMS.map(renderNavRow))
                    .child(
                      div()
                        .mt(10)
                        .pt(8)
                        .px(14)
                        .pb(6)
                        .text_size(UI.fsMeta)
                        .font_semibold()
                        .text_color(c.dim)
                        .child(t("settings.groupMachine"))
                    )
                    .children(MACHINE_NAV_ITEMS.map(renderNavRow))
                )
                .child(
                  v_flex()
                    .flex_none()
                    .bg(c.chrome)
                    .py(8)
                    .gap(0)
                    .child(
                      div()
                        .px(14)
                        .py(6)
                        .text_size(UI.fsMeta)
                        .font_semibold()
                        .text_color(c.dim)
                        .child(t("settings.herdrApp"))
                    )
                    .child(nativeLink("set-herdr-look", "palette", t("settings.herdrLook"), "look"))
                    .child(nativeLink("set-herdr-alerts", "bell", t("settings.herdrAlerts"), "alerts"))
                    .child(
                      nativeLink(
                        "set-herdr-all",
                        "sliders",
                        shortcut("app.settings")
                          ? t("settings.herdrAllWithKey", { key: shortcut("app.settings") })
                          : t("settings.herdrAll"),
                        null
                      )
                    )
                )
            )
            // Right Scrollable Flush Settings Pane
            .child(
              (() => {
                const bodyScroll = this.tabScrolls?.[this.tab] || this.tabScrolls?.agents;
                let pane = v_flex()
                  .id(`set-body-scroll-${this.tab}`)
                  .flex_1()
                  .h_full()
                  .min_h(0)
                  .min_w(0)
                  .bg(c.popover)
                  .overflow_y_scrollbar()
                  .p(0);
                if (bodyScroll) pane = pane.track_scroll(bodyScroll);
                return pane
                  .child(
                    this.animatedReveal(
                      "set-summary-reveal",
                      showSummary,
                      h_flex()
                        .w_full()
                        .px(16)
                        .py(10)
                        .gap(8)
                        .items_center()
                        .bg(c.indigoSoft)
                        .child(svg(I("sparkles")).w(15).h(15).flex_none().text_color(c.indigo))
                        .child(
                          flexTruncateText(t(tabSummaryKeys[this.tab] || "settings.summaryGeneral"), {
                            size: UI.fsSub,
                            color: c.fg,
                          })
                        ),
                      { duration: 180, opacityDuration: 150 }
                    )
                  )
                  .child(body);
              })()
            )
        ),
    });
  }
}
