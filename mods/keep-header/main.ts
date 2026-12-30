import { View, div, svg } from "gpui-kit";
import type { Color, AsyncContext, Context, Element } from "gpui-kit";
import { h_flex, type InputState, ScrollHandle } from "gpui-base";
import { run, nextCommand, window as hostWindow, checking, setShared, openOverlay, closeOverlay } from "herdr";
import {
  C,
  I,
  UI,
  ACTION_ICON,
  activityGlyph,
  zedVRule,
  zedHoverGroup,
  branchMark,
  renderAgentIcon,
  agentMeta,
  renderNextWaitingPill,
  renderProjectIcon,
  getState,
  readStateRev,
  getSettings,
  getAllProjects,
  lookupSessionView,
  resolveSessionView,
  threadStateSince,
  formatTimeClock,
  resolveEffectiveProject,
  findLayoutNode,
  isPanelOpen,
  getThreadFileStage,
  fileStageSignature,
  resolveSubtabChildren,
  applySubtabOrder,
  runNavigationCommand,
  showSubAgent,
  stopSubAgent,
  isSubAgentRunning,
  activateFileTab,
  closeFileTab,
  pinFileTab,
  reorderFileTabs,
  splitFileTab,
  unsplitFileTab,
  setFileStageMode,
  fileTabKey,
  fileExtensionOf,
  fileExtensionColor,
  setHeaderSubtabsMode,
  HEADER_BOUNDS_KEY,
  zedTab,
  zedReorderStrip,
  zedScrollRegion,
  type OpenFileTab,
  toggleLeftSidebar,
  toggleRightPanel,
  pinThread,
  unpinThread,
  requestSettleThread,
  reattachThread,
  wakeThread,
  awaitChildrenThread,
  renameThread,
  titlebarLeftPadding,
  buildShortcutMap,
  openNewThreadDialog,
  openProjectHome,
  closeProjectHome,
  isProjectHomeOpen,
  findUnifiedProjectByKey,
  getUnifiedProjects,
  bindingPrefKey,
  getRememberedRightPanelTab,
  capturePopupTriggerPress,
  toggleAnchoredPopup,
  closeActivePopup,
  openHandoffPopup,
  getActiveHandoffForTab,
  handoffCancel,
  handoffTargetMention,
  zedIconBtn,
  zedBtn,
  zedInputBar,
  zedPill,
  t,
  withFrameSnapshot,
  frameShared as shared,
  frameSpaces as spaces,
  framePanes as panes,
  frameTerminals as terminals,
  frameAgents as agents,
  frameFocused as focused,
  frameLayout as layout,
  createViewScope,
  zedInteractive,
  flexTruncateText,
  normalizeKey,
  newTextInput,
  clearFocusedField,
  focusThreadContent,
  setInputFocusTracked,
  loadSettingsFromDisk,
  refreshLocalHostLabel,
  setSyncTimerProviderFromCx,
  markKeepHeaderMounted,
  startDaemonSync,
  stopDaemonSync,
  checkPendingDaemonReconnect,
  flushDaemonRpcOutbox,
  flushDaemonRpcActions,
  syncToastTimer,
  syncSessionNotices,
  syncHostChrome,
  resolveFocusedTab,
  sweepUiFlightHints,
  markTabSeen,
  reportTabInFront,
  getDaemonStatus,
  getDaemonPeers,
  daemonPeersSignature,
  hostZoom,
  estimateTextW,
  fairTextWidth,
} from "../../src/keep_core.ts";
import type { ActivePopupState, KeepCx, ThemePalette, ViewScope } from "../../src/keep_types.ts";

/** Header room that keeps the tabs in the header: the main tab and about two more, the rest scroll. */
const MIN_TABS_W = 440;
const TAB_ARROW_W = 24;
/** The thread tab keeps this much room for its title while other things give way. */
const MIN_TITLE_W = 160;
const MAX_TITLE_W = 360;
const RENAME_W = 240;
/** The attention button in its short form, with a count of up to two digits, and the space beside it. */
const WAITING_PILL_W = 64;
/** A button that fills the header's height. */
const BAR_BTN_W = UI.icon + UI.inset * 2;
/** The project tab with its icon alone, inside the header's own 12px. */
const CRUMB_ICON_W = 28;

interface ProjectTabState {
  selected: boolean;
  compactXs: boolean;
  compactSm: boolean;
  sideHidden: boolean;
}
const MIN_TERMINAL_W = 360;
/** The right panel's own and least width in layouts/keep.json. */
const PANEL_W = 436;
const PANEL_MIN_W = 200;

/** States the header names beside the title. The rest show as the tab's dot and in its tooltip. */
const PILL_TONE: Record<string, string> = {
  pending_approval: "blocked",
  awaiting_input: "indigo",
  awaiting_children: "working",
  failed: "error",
  plan_ready: "violet",
};

/** Width to reserve for a medium label: 5% over the estimate covers its error and the heavier face. */
function labelWidth(text: string): number {
  return Math.ceil(estimateTextW(text, UI.fsSub) * 1.05);
}

/** A sub-agent tab without its name: padding, icon, dot and edge. */
const SUBTAB_CHROME_W = 59;
/** The mark before the first sub-agent tab. */
const BRANCH_MARK_W = 26;
const TAB_ICON = 15;

/** What every thread and sub-agent tab starts with: the agent, and what it is doing. */
function agentAndStatus(icon: Element, glyph: Element): Element {
  return h_flex().flex_none().items_center().gap(4).child(icon).child(glyph);
}
const MIN_SUBTAB_TEXT_W = 132;
const MAX_SUBTAB_TEXT_W = 320;

export default class KeepHeader extends View {
  _closed!: boolean;
  _focusHoldActive!: boolean;
  _asyncCx!: AsyncContext | null;
  _cancelFocusRetainTimer!: (() => void) | null;
  _cancelNoticeRecheck!: (() => void) | null;
  _cancelInFrontTimer!: (() => void) | null;
  /** When the thread in front has to be reported again; `Infinity` while none is. */
  _inFrontDueAt!: number;
  _scope!: ViewScope | null;
  _snoozePress!: ReturnType<typeof capturePopupTriggerPress> | null;
  _morePress!: ReturnType<typeof capturePopupTriggerPress> | null;
  _lastSyncSig!: string;
  _lastCollapseAt!: number;
  _renameTabId!: string | null;
  _renameInput!: InputState | null;
  headerBucket!: "xs" | "sm" | "md";
  _hdrW!: number;
  /** The header's width in window pixels; 0 until the first layout. */
  _hdrPx!: number;
  _panelFitKey!: string;
  /** The panel narrowed for the terminal: its width before and after. */
  _panelFit!: { from: number; to: number } | null;
  _lastSubtabsOverlaySig!: string;
  _subtabsOverlayId!: string | null;
  _tabScroll!: ScrollHandle | null;
  _splitScroll!: ScrollHandle | null;
  _tabWidths!: Record<string, number>;
  _tabSlotW!: number;
  _lastTabRevealSig!: string;
  _stripTabId!: string;
  /** The sub-agent tab under the pointer, by address. */
  _hoveredSubtab!: string | null;
  _lastSplitRevealSig!: string;
  _cancelTabRefresh!: (() => void) | null;
  _fileDragCandidate!: {
    path: string;
    machine: string | null;
    from: "left" | "split";
    startX: number;
    startY: number;
  } | null;
  _fileDragActive!: {
    path: string;
    machine: string | null;
    from: "left" | "split";
    dropZone: "right" | "bottom" | "merge" | null;
  } | null;

  close() {
    this._closed = true;
    this._focusHoldActive = false;
    this._asyncCx = null;
    this._cancelFocusRetainTimer?.();
    this._cancelFocusRetainTimer = null;
    this._cancelNoticeRecheck?.();
    this._cancelNoticeRecheck = null;
    this._cancelInFrontTimer?.();
    this._cancelInFrontTimer = null;
    stopDaemonSync({ disconnect: true });
    this._tabScroll?.release();
    this._tabScroll = null;
    this._splitScroll?.release();
    this._splitScroll = null;
    this.releaseRenameInput();
    this._renameTabId = null;
    this._scope?.close();
    this._scope = null;
  }

  init(_props: Record<string, any> | undefined, cx: AsyncContext) {
    this._closed = false;
    this._focusHoldActive = false;
    this._asyncCx = null;
    this._cancelFocusRetainTimer = null;
    this._cancelNoticeRecheck = null;
    this._cancelInFrontTimer = null;
    this._inFrontDueAt = Infinity;
    this._scope = createViewScope(this, cx, { modName: "keep-header", slot: "header" });
    this._snoozePress = null;
    this._morePress = null;
    this._lastSyncSig = "";
    this._lastCollapseAt = 0;
    this._renameTabId = null;
    this._renameInput = null;
    this.headerBucket = "md";
    this._hdrW = 960;
    this._hdrPx = 0;
    this._panelFitKey = "";
    this._panelFit = null;
    this._lastSubtabsOverlaySig = "";
    this._subtabsOverlayId = null;
    this._tabScroll = ScrollHandle.new();
    this._splitScroll = ScrollHandle.new();
    this._hoveredSubtab = null;
    this._tabWidths = {};
    this._tabSlotW = 0;
    this._lastTabRevealSig = "";
    this._stripTabId = "";
    this._lastSplitRevealSig = "";
    this._cancelTabRefresh = null;
    this._fileDragCandidate = null;
    this._fileDragActive = null;

    if (!checking()) {
      setSyncTimerProviderFromCx(cx);
      markKeepHeaderMounted();
      this._scope.spawn(async (c2, isClosed) => {
        this._asyncCx = c2;
        await loadSettingsFromDisk();
        if (isClosed()) return;
        const savedTab = getRememberedRightPanelTab();
        if (savedTab && savedTab !== "diff") {
          run("layout.select", { stack: "panel-body", child: savedTab });
        }
        startDaemonSync(c2);
        c2.notify();
        await refreshLocalHostLabel();
        if (!isClosed()) c2.notify();
      });

      this._scope.spawn(async (cCmd, isClosed) => {
        if (!this._asyncCx) this._asyncCx = cCmd;
        while (!isClosed()) {
          const cmd = await nextCommand().catch(() => null);
          if (!cmd || isClosed()) break;
          if (runNavigationCommand(cmd, cCmd)) {
            cCmd.notify();
          } else if (cmd === "toggle_sidebar") {
            toggleLeftSidebar(cCmd);
            cCmd.notify();
          } else if (cmd === "toggle_panel") {
            toggleRightPanel(null, cCmd);
          } else if (cmd === "flush_outbox") {
            flushDaemonRpcOutbox(cCmd).catch(() => {});
          } else if (cmd === "flush_actions") {
            flushDaemonRpcActions(cCmd).catch(() => {});
          } else if (cmd === "reconnect_daemon") {
            checkPendingDaemonReconnect();
            cCmd.notify();
          } else if (cmd === "open_project_home") {
            const stNow = getState();
            if (isProjectHomeOpen(stNow)) {
              closeProjectHome();
            } else {
              const curTabId = focused()?.tab || null;
              const allSp = spaces();
              const curSp =
                allSp.find((x) => x.id === focused()?.space) ||
                allSp.find((x) => x.tabs?.some((tb) => tb.id === curTabId)) ||
                null;
              const gi = curSp
                ? stNow.gitCache?.[`${curSp.machine || "local"}::${curSp.folder}`] || stNow.gitCache?.[curSp.folder]
                : null;
              const curSettings = getSettings();
              const eff = curSp
                ? resolveEffectiveProject(curSp, gi, curSettings.sidebarProjectGroupingMode || "repository")
                : null;
              const uProj =
                eff && !eff.isScratch
                  ? findUnifiedProjectByKey(eff.key, stNow, allSp)
                  : getUnifiedProjects(stNow, allSp).find((p) => !p.isScratch) || null;
              if (uProj) openProjectHome(uProj.projectId, { prevTabId: curTabId });
            }
            cCmd.notify();
          } else {
            if (isProjectHomeOpen(getState())) continue;
            const curTab =
              focused()?.tab ||
              spaces()
                .flatMap((x) => x.tabs || [])
                .find((tb) => tb.active)?.id ||
              null;
            if (!curTab) continue;
            if (cmd === "rename_thread") {
              this.startRename(curTab, cCmd);
            } else if (cmd === "toggle_settle") {
              const sess = lookupSessionView(getState().sessions, curTab);
              requestSettleThread(curTab, sess?.shelf !== "settled", "shortcut");
              cCmd.notify();
            } else if (cmd === "open_snooze") {
              const sess = lookupSessionView(getState().sessions, curTab);
              toggleAnchoredPopup({
                triggerId: `cmd-snz-${curTab}`,
                fromShortcut: true,
                mod: "keep-snooze",
                width: UI.popupSnoozeW,
                props: { tabId: curTab, title: sess?.title || "" },
              });
              cCmd.notify();
            } else if (cmd === "open_handoff") {
              const sess = lookupSessionView(getState().sessions, curTab);
              openHandoffPopup(null, { tabId: curTab, title: sess?.title || "" }, { fromShortcut: true });
              cCmd.notify();
            } else if (cmd === "toggle_pin") {
              const sess = lookupSessionView(getState().sessions, curTab);
              if (sess?.shelf === "pinned" || sess?.pinnedAt != null) unpinThread(curTab);
              else pinThread(curTab);
              cCmd.notify();
            }
          }
        }
      });
    }
  }

  startRename(tabId: string | null | undefined, cx: KeepCx | null = null) {
    if (!tabId) return;
    const sp = spaces().find((x) => x.tabs?.some((tb) => tb.id === tabId)) || null;
    const tab = sp?.tabs?.find((tb) => tb.id === tabId) || null;
    const st = getState();
    const sess = lookupSessionView(st.sessions, tabId);
    const curTitle = sess?.title || (tab?.name && tab.name !== String(tab?.index) ? tab.name : "") || "";
    closeActivePopup("action");
    if (!this._renameInput) {
      this._renameInput = newTextInput(
        { placeholder: t("header.renamePlaceholder") },
        {
          initialFocused: true,
          field: "header-rename",
        }
      );
      this._renameInput.on("submit", (_e, c2) => this.commitRename(c2));
    }
    this._renameTabId = tabId;
    this._renameInput.set_value(curTitle);
    setInputFocusTracked(this._renameInput, true);
    this._renameInput.focus();
    cx?.notify?.();
  }

  releaseRenameInput(): void {
    this._renameInput?.release?.();
    this._renameInput = null;
    clearFocusedField("header-rename");
  }

  /** The arrows read the scroll offset, which changes after the next layout; the second pass covers a slow frame. */
  refreshTabStrip(): void {
    this._cancelTabRefresh?.();
    const refresh = (delays: number[]): void => {
      this._cancelTabRefresh =
        this._scope?.after(delays[0], () => {
          this._scope?.notify();
          if (delays.length > 1) refresh(delays.slice(1));
        }) ?? null;
    };
    refresh([60, 250]);
  }

  commitRename(cx: KeepCx | null = null) {
    const tabId = this._renameTabId;
    if (!tabId || !this._renameInput) return;
    const val = String(this._renameInput.value() || "").trim();
    this._renameTabId = null;
    this.releaseRenameInput();
    renameThread(tabId, val);
    focusThreadContent(tabId);
    cx?.notify?.();
  }

  cancelRename(cx: KeepCx | null = null) {
    if (!this._renameTabId && !this._renameInput) return;
    const tabId = this._renameTabId;
    this._renameTabId = null;
    this.releaseRenameInput();
    if (tabId) focusThreadContent(tabId);
    cx?.notify?.();
  }

  /** Narrows the panel while the terminal beside it has too little room, and widens it back later. */
  fitPanel(): void {
    if (this._closed || this._hdrPx <= 0 || !isPanelOpen("panel")) return;
    const tree = layout() as Record<string, any> | null;
    const px = Number(findLayoutNode(tree?.root || tree, "panel")?.px) || this._panelFit?.to || PANEL_W;
    // A width the user dragged since then is the new one to keep.
    const from = this._panelFit && Math.abs(this._panelFit.to - px) <= 1 ? this._panelFit.from : px;
    const room = Math.round(this._hdrPx / hostZoom()) - MIN_TERMINAL_W;
    const to = Math.min(from, Math.max(PANEL_MIN_W, room));
    this._panelFit = to < from ? { from, to } : null;
    if (Math.abs(to - px) > 1) run("layout.resize", { id: "panel", px: to });
  }

  winControls(c: ThemePalette, w: ReturnType<typeof hostWindow>): Element | null {
    if (!w?.buttons) return null;
    return h_flex()
      .flex_none()
      .pr(UI.inset)
      .gap(2)
      .items_center()
      .child(zedVRule(c))
      .child(
        zedIconBtn(c, {
          id: "hdr-win-min",
          icon: "minimize",
          tip: t("header.minimizeWindow"),
          onClick: () => run("window.minimize"),
        })
      )
      .child(
        zedIconBtn(c, {
          id: "hdr-win-max",
          icon: w.maximized ? "restore-window" : "maximize",
          tip: w.maximized ? t("header.restoreWindow") : t("header.maximizeWindow"),
          onClick: () => run("window.maximize"),
        })
      )
      .child(
        zedIconBtn(c, {
          id: "hdr-win-close",
          icon: "x",
          tip: t("header.closeWindow"),
          edgeRight: true,
          confirmRequired: true,
          onClick: () => run("window.close"),
        })
      );
  }

  /** The first tab: it opens Project home and is the current tab there. */
  projectTab(
    c: ThemePalette,
    {
      name,
      nameMaxW,
      project,
      isScratch = false,
      selected,
      compactXs,
      compactSm,
      sideHidden,
      onOpen = null,
    }: ProjectTabState & {
      name: string;
      /** 0 leaves the icon alone; the name moves to the tooltip. */
      nameMaxW: number;
      project: {
        color?: string | null;
        faviconPath?: string | null;
        faviconMachine?: string | null;
        icon?: string | null;
        repoIdentity?: string | null;
        projectId?: string | null;
        persistedKey?: string | null;
        key?: string | null;
      };
      isScratch?: boolean;
      onOpen?: (() => void) | null;
    }
  ): Element {
    return zedTab(
      h_flex()
        .relative()
        .h_full()
        .when(!compactSm, (el) => el.flex_none())
        .when(compactSm, (el) => el.flex_initial().min_w(16 + 2 * (compactXs ? 10 : 12)))
        .overflow_hidden()
        .px(compactXs ? 10 : 12)
        .gap(compactXs ? 4 : 6)
        .items_center()
        .when(sideHidden, (el) => el.border_l_1().border_color(c.border))
        .when(!selected || nameMaxW <= 0, (el) =>
          el.tooltip(nameMaxW <= 0 ? name : t(isScratch ? "header.newThreadScratchTip" : "projectHome.openTip"))
        )
        .child(
          renderProjectIcon(name, {
            isScratch,
            size: 16,
            c,
            showFavicons: getSettings().showRepoFavicons !== false,
            color: project.color as Color | null | undefined,
            faviconPath: project.faviconPath,
            faviconMachine: project.faviconMachine,
            icon: project.icon,
            seed: project.repoIdentity || project.projectId || project.persistedKey || project.key || name,
          })
        )
        .when(nameMaxW > 0, (el) =>
          el.child(flexTruncateText(name, { size: UI.fsSub, weight: "medium", flex: false, maxW: nameMaxW }))
        ),
      {
        id: "hdr-project-crumb",
        variant: "document",
        label: name,
        selected,
        stopProp: true,
        onClick: () => {
          if (!selected) onOpen?.();
        },
      }
    );
  }

  render(cx: Context): Element {
    return withFrameSnapshot(() => {
      const c = C();
      const s = getSettings();
      const st = getState();
      const shortcut = buildShortcutMap();
      const tipWithKey = (label: string, action: string) => {
        const k = shortcut(action);
        return k ? `${label} (${k})` : label;
      };
      const quiet = Boolean(s.uxQuietChrome);
      const w = hostWindow();
      const allSpaces = spaces();
      const allPanes = panes();
      const allTerms = terminals();
      const allAgents = agents();
      const termMap = new Map(allTerms.map((t) => [t.address, t]));
      const agentMap = new Map(allAgents.map((a) => [a.address, a]));
      const f = focused();
      const lTree = layout() as Record<string, any> | null;

      if (!checking()) {
        checkPendingDaemonReconnect();
        flushDaemonRpcOutbox(cx);
        flushDaemonRpcActions(cx);
        syncToastTimer(cx);
        const dStatus = getDaemonStatus();
        const dPeers = getDaemonPeers();
        const fRetain = shared("keep.focusRetain") as Record<string, any> | null;
        const fTrack = shared("keep.focusTrack") as Record<string, any> | null;
        const termColNode = findLayoutNode(lTree?.root || lTree, "terminal-col");
        const fileStageNode = findLayoutNode(lTree?.root || lTree, "file-stage");
        const fileBottomNode = findLayoutNode(lTree?.root || lTree, "file-stage-bottom");
        const resolvedFocusTabId = resolveFocusedTab(f, allSpaces).tabId || "";
        const activeFileStageSig = resolvedFocusTabId ? fileStageSignature(getThreadFileStage(resolvedFocusTabId)) : "";
        const stateRev = readStateRev();
        const outboxArr = shared("keep.rpcOutbox") as any[] | null;
        const outboxLen = Array.isArray(outboxArr) ? outboxArr.length : 0;
        const flightObj = shared("keep.rpcActionFlight") as Record<string, any> | null;
        const hasFlight = Boolean(flightObj && Object.keys(flightObj).length > 0);
        const useDetailedDomainSig = stateRev <= 0 || outboxLen > 0 || hasFlight;
        const syncSig = [
          f?.space || "",
          f?.tab || "",
          resolvedFocusTabId,
          f?.shown || "",
          w?.active !== false ? "active" : "inactive",
          st.ui?.projectHomeKey || "",
          st.ui?.projectHomeBindingKey || "",
          termColNode ? (termColNode.hidden ? "1" : "0") : "none",
          fileStageNode ? (fileStageNode.hidden ? "1" : "0") : "none",
          fileBottomNode ? (fileBottomNode.hidden ? "1" : "0") : "none",
          activeFileStageSig,
          fRetain ? `${fRetain.tabId}:${fRetain.kind}:${fRetain.attempts}:${fRetain.lastSelectAt}` : "",
          fTrack
            ? `${fTrack.currentTab || ""}:${fTrack.prevTab || ""}:${fTrack.prevTabVanished ? 1 : 0}:${fTrack.prevTabTransitionKind || ""}:${fTrack.changedAt || 0}`
            : "",
          dStatus.status || "",
          dStatus.errorCode || "",
          daemonPeersSignature(dPeers),
          JSON.stringify(shared("keep.machineHomes") || {}),
          // A host alert keep-toast just held must sync once so its deadline can be scheduled.
          JSON.stringify(shared("keep.heldDoneAlerts") || {}),
          allSpaces
            .map(
              (x) =>
                `${x.id}:${x.active ? 1 : 0}:${x.name}:${(x.tabs || []).map((tb) => `${tb.id}:${tb.settled ? 1 : 0}:${tb.active ? 1 : 0}`).join(",")}`
            )
            .join(";"),
          allPanes.map((p) => `${p.pane}:${p.tab}:${p.terminal || ""}:${p.mod || ""}`).join(";"),
          allTerms.map((t) => `${t.address}:${t.state || ""}:${t.status || ""}:${t.parent || ""}`).join(";"),
          useDetailedDomainSig
            ? Object.entries(st.sessions || {})
                .map(
                  ([id, sObj]) =>
                    `${id}:${sObj.revision || 0}:${sObj.shelf || ""}:${sObj.residency || ""}:${sObj.effectiveActivity || ""}:${sObj.isWorkingEffective ? 1 : 0}:${sObj.awaitingChildrenSince ? 1 : 0}:${sObj.primaryAttention?.kind || ""}:${sObj.primaryAttention?.source || ""}:${sObj.wake?.seq || 0}:${sObj.turnStarts || 0}:${sObj.unread ? 1 : 0}:${sObj.children?.total || 0}:${sObj.children?.working || 0}:${sObj.children?.attention || 0}:${sObj.children?.failed || 0}:${(sObj.children?.items || []).map((c: any) => `${c?.address || ""}:${c?.status || ""}:${c?.termState || ""}`).join(",")}:${(sObj.recentFailedChildren || []).map((c: any) => `${c?.address || ""}:${c?.status || ""}`).join(",")}:${sObj.detachedFromTab || ""}`
                )
                .join(";")
            : `rev:${stateRev}`,
        ].join("||");
        // Without a timer any later render reports.
        if (syncSig !== this._lastSyncSig || Date.now() >= this._inFrontDueAt) {
          this._lastSyncSig = syncSig;
          const noticeRecheckAt = syncSessionNotices();
          this._cancelNoticeRecheck?.();
          this._cancelNoticeRecheck = null;
          // A held parent alert can come due with no state change: sync again at its deadline.
          if (noticeRecheckAt != null && this._scope?.after) {
            this._cancelNoticeRecheck = this._scope.after(
              Math.max(0, noticeRecheckAt - Date.now()) + 50,
              () => {
                this._cancelNoticeRecheck = null;
                if (!this._closed) {
                  this._lastSyncSig = "";
                  this._scope?.notify?.(this._asyncCx);
                }
              },
              this._asyncCx
            );
          }
          const chromeRes = syncHostChrome(st, f, allSpaces, allPanes, allTerms);
          this._focusHoldActive = Boolean(chromeRes?.focusActive);
          if (chromeRes?.focusActive) {
            if (!this._cancelFocusRetainTimer && this._scope?.after) {
              this._cancelFocusRetainTimer = this._scope.after(
                100,
                () => {
                  this._cancelFocusRetainTimer = null;
                  if (!this._closed) {
                    this._lastSyncSig = "";
                    this._scope?.notify?.(this._asyncCx);
                  }
                },
                this._asyncCx
              );
            }
          } else if (this._cancelFocusRetainTimer) {
            this._cancelFocusRetainTimer();
            this._cancelFocusRetainTimer = null;
          }
          this._scope?.spawn(async (c2, isClosed) => {
            if (isClosed()) return;
            const prevRev = readStateRev();
            const prevOutbox = JSON.stringify(shared("keep.rpcOutbox") || []);
            const prevFlight = JSON.stringify(shared("keep.rpcActionFlight") || []);
            sweepUiFlightHints();
            this._cancelInFrontTimer?.();
            this._cancelInFrontTimer = null;
            this._inFrontDueAt = Infinity;
            const currentTab = focused()?.tab;
            const homeOpenNow = isProjectHomeOpen(st);
            if (
              !homeOpenNow &&
              !chromeRes?.suppressMarkSeen &&
              currentTab &&
              currentTab === f?.tab &&
              hostWindow()?.active !== false
            ) {
              markTabSeen(currentTab);
              this._inFrontDueAt = reportTabInFront(currentTab);
              if (this._inFrontDueAt !== Infinity) {
                this._cancelInFrontTimer =
                  this._scope?.after(
                    Math.max(0, this._inFrontDueAt - Date.now()),
                    () => this._scope?.notify?.(this._asyncCx),
                    this._asyncCx
                  ) ?? null;
              }
            }
            const nextRev = readStateRev();
            const nextOutbox = JSON.stringify(shared("keep.rpcOutbox") || []);
            const nextFlight = JSON.stringify(shared("keep.rpcActionFlight") || []);
            if (nextRev !== prevRev || nextOutbox !== prevOutbox || nextFlight !== prevFlight) {
              c2?.notify?.();
            }
          });
        } else if (!fRetain?.tabId && !this._focusHoldActive && this._cancelFocusRetainTimer) {
          this._cancelFocusRetainTimer();
          this._cancelFocusRetainTimer = null;
        }
      }

      const sp = allSpaces.find((x) => x.id === f?.space) || allSpaces.find((x) => x.active) || null;
      const tab = sp?.tabs?.find((t) => t.id === f?.tab) || sp?.tabs?.find((t) => t.active) || null;

      if (this._renameTabId && (!tab || tab.id !== this._renameTabId)) {
        this._renameTabId = null;
        this.releaseRenameInput();
      }

      const sideHidden = Boolean(findLayoutNode(lTree?.root || lTree, "sidebar")?.hidden);
      const panelOpen = isPanelOpen("panel");
      const panelTab = findLayoutNode(lTree?.root || lTree, "panel-body")?.active || st.ui.rightPanelTab || "diff";
      const padL = sideHidden ? titlebarLeftPadding() : 12;
      const activePopup = shared("keep.activePopup") as ActivePopupState | null;
      const activePopupTrigger = activePopup?.open ? activePopup.triggerId : null;
      const onHdrSize = (sz: { width: number; height: number }, c2: Context) => {
        if (!sz || sz.width <= 0) return;
        const zoom = hostZoom();
        const wLog = sz.width / zoom;
        const roundedW = Math.round(wLog);
        const wDelta = Math.abs(roundedW - (this._hdrW || 0));
        if (roundedW > 0) this._hdrW = roundedW;
        this._hdrPx = sz.width;
        const prevHdrW = Number(shared("keep.hdrW") || 0);
        if (roundedW > 0 && (prevHdrW === 0 || Math.abs(roundedW - prevHdrW) >= 16)) {
          setShared("keep.hdrW", roundedW);
        }
        const curSideW = Number(shared("keep.sideW")) || 0;
        const layoutSidePx = Number(findLayoutNode(lTree?.root || lTree, "sidebar")?.px) || 0;
        const hdrX = sideHidden ? 0 : curSideW > 0 ? curSideW : layoutSidePx || 312;
        const prevHb = shared(HEADER_BOUNDS_KEY) as { x?: number; width?: number } | null;
        if (!prevHb || Math.abs((prevHb.width || 0) - roundedW) >= 8 || Math.abs((prevHb.x || 0) - hdrX) >= 8) {
          setShared(HEADER_BOUNDS_KEY, { x: Math.round(hdrX), y: UI.barH, width: roundedW, height: UI.barH });
        }
        const nextB: "xs" | "sm" | "md" = wLog < 540 ? "xs" : wLog < 680 ? "sm" : "md";
        const changed = nextB !== this.headerBucket || wDelta >= 16;
        if (nextB !== this.headerBucket) this.headerBucket = nextB;
        const totalW = sideHidden ? wLog : wLog + (curSideW > 0 ? curSideW : layoutSidePx || 312);
        const ready = wLog > 0 && (sideHidden || curSideW > 0);
        if (!checking() && ready && panelOpen) {
          if (sideHidden || totalW >= 960) {
            this.fitPanel();
          } else if (Date.now() - (this._lastCollapseAt || 0) >= 200) {
            this._lastCollapseAt = Date.now();
            run("layout.hide", { id: "panel" });
          }
        }
        if (changed) {
          c2?.notify?.();
        }
      };
      // Opening the panel or changing the zoom takes room from the terminal without resizing the header.
      const panelFitKey = panelOpen ? String(hostZoom()) : "";
      if (panelFitKey !== this._panelFitKey) {
        this._panelFitKey = panelFitKey;
        if (panelOpen && !checking()) this._scope?.after(0, () => this.fitPanel());
      }
      // The sidebar holds this button; without the sidebar, the header does.
      const waitingPill = sideHidden ? renderNextWaitingPill(c, { id: "hdr-next-waiting" }) : null;
      const compactXs = this.headerBucket === "xs";
      const compactSm = this.headerBucket === "sm" || compactXs;
      const tight = compactXs && this._hdrW > 0 && this._hdrW < 420;

      const homeOpen = isProjectHomeOpen(st);
      const homeProj = homeOpen ? findUnifiedProjectByKey(st.ui.projectHomeKey, st, allSpaces) : null;
      const tabState: ProjectTabState = { selected: homeOpen, compactXs, compactSm, sideHidden };

      if (!sp || !tab) {
        return h_flex()
          .id("keep-header-root")
          .size_full()
          .pl(sideHidden ? padL : 0)
          .items_center()
          .justify_between()
          .overflow_hidden()
          .on_size_change(onHdrSize)
          .bg(c.chrome)
          .child(
            h_flex()
              .h_full()
              .items_center()
              .when(sideHidden, (el) =>
                el.child(
                  zedIconBtn(c, {
                    id: "hdr-show-sidebar",
                    flush: true,
                    icon: "sidebar",
                    tip: tipWithKey(t("header.showSidebar"), "keep-header.toggle_sidebar"),
                    quiet,
                    onClick: (_e, cx) => toggleLeftSidebar(cx),
                  })
                )
              )
              .when(Boolean(waitingPill), (el) => el.child(div().flex_none().px(8).child(waitingPill!)))
              .when(homeProj !== null, (el) =>
                el.child(this.projectTab(c, { ...tabState, name: homeProj!.name, nameMaxW: 240, project: homeProj! }))
              )
          )
          .when(Boolean(w?.buttons), (el) => el.child(this.winControls(c, w)!));
      }

      const tabPanes = allPanes.filter((p) => p.tab === tab.id);
      const info = resolveSessionView(
        tab,
        sp,
        lookupSessionView(st.sessions, tab.id),
        s,
        st,
        tabPanes,
        termMap,
        agentMap,
        c
      );
      const baseProj = resolveEffectiveProject(sp, info.gitInfo, s.sidebarProjectGroupingMode);
      const proj =
        getAllProjects(st, allSpaces).find((p) => p.key === baseProj.key || p.spaceIds?.includes(sp.id)) || baseProj;

      // Project home can show another project than the thread's; its tab names the one on screen.
      const crumbProj =
        homeProj ?? (!proj.isScratch ? findUnifiedProjectByKey(proj.persistedKey || proj.key, st, allSpaces) : null);
      const crumbName =
        homeProj?.name ||
        (proj.isScratch ? t("common.noProject") : crumbProj?.name || proj.name || sp.name || t("common.project"));
      /** A tab pressed on Project home brings the thread's area back first. */
      const leaveHome = (): void => {
        if (homeOpen) closeProjectHome({ restorePrev: false });
      };
      const crumbMaxW = compactXs ? 56 : compactSm ? 96 : 136;

      const handoff = getActiveHandoffForTab(tab.id, st);
      const activeHo = handoff && !["completed", "cancelled"].includes(handoff.status) ? handoff : null;
      const canAwait = Boolean(info.canAwaitChildren || info.isAwaitingChildren);
      const isRenamingCur = this._renameTabId === tab.id && Boolean(this._renameInput);
      const hdrW = this._hdrW || Number(shared("keep.hdrW")) || 960;

      // What fits beside the title: the status pill gives way first, then the project name, then the
      // label of the settle button. While renaming, the thread's buttons step aside as well.
      const titleFloor = isRenamingCur ? RENAME_W : MIN_TITLE_W;
      const stateBtns = (tight ? 1 : 3) + (info.detachedFromTab ? 1 : 0);
      const actionsW = isRenamingCur
        ? 0
        : (stateBtns + (compactXs ? 2 : 3) + (canAwait ? 1 : 0)) * BAR_BTN_W + 1 + (activeHo ? 185 : 0);
      // Beside a hidden sidebar: its button, and the project tab's own padding, which `padL` holds otherwise.
      const sideW = (sideHidden ? BAR_BTN_W + 12 : 0) + (waitingPill ? WAITING_PILL_W : 0);
      let room = hdrW - padL - 14 - sideW - (w?.buttons ? 113 : 0) - actionsW;

      let primaryBtn: Element | null = null;
      if (s.uxGroupAttention && !compactXs && !isRenamingCur) {
        const act = info.snoozedActive
          ? {
              label: t("common.wakeNow"),
              icon: "bell",
              variant: "warn",
              onClick: () => wakeThread(tab.id),
            }
          : info.settled
            ? {
                label: t("common.unsettle"),
                icon: ACTION_ICON.unsettle,
                variant: "primary",
                onClick: () => requestSettleThread(tab.id, false, "manual"),
              }
            : {
                label: t("common.settle"),
                icon: ACTION_ICON.settle,
                variant: "default",
                onClick: () => requestSettleThread(tab.id, true, "manual"),
              };
        // It replaces the settle icon, except on a snoozed thread, which keeps both.
        const extraW = Math.max(92, 44 + labelWidth(act.label)) - (info.snoozedActive ? 0 : BAR_BTN_W);
        if (room - extraW - CRUMB_ICON_W >= titleFloor) {
          room -= extraW;
          primaryBtn = zedBtn(c, { id: "hdr-primary-act", ...act, flush: true, minW: compactSm ? null : 92 });
        }
      }

      const crumbW = 34 + Math.min(crumbMaxW, labelWidth(crumbName));
      const showCrumbName = !tight && room - crumbW >= titleFloor;
      room -= showCrumbName ? crumbW : CRUMB_ICON_W;
      const subChildren = applySubtabOrder(tab.id, resolveSubtabChildren(tab.id, st));
      const shownAddr = typeof f?.shown === "string" && f.shown ? f.shown : null;
      const fileStage = getThreadFileStage(tab.id);
      const splitKeySet = new Set(fileStage.mode === "split" ? fileStage.splitFiles || [] : []);
      const leftFileTabs: OpenFileTab[] = fileStage.files.filter(
        (ft) => !splitKeySet.has(fileTabKey(ft.path, ft.machine))
      );
      const splitFileTabs: OpenFileTab[] = fileStage.files.filter((ft) =>
        splitKeySet.has(fileTabKey(ft.path, ft.machine))
      );
      const extraTabsCount = subChildren.length + leftFileTabs.length + splitFileTabs.length;

      // Responsive Auto vs Forced Header vs Forced Frameless Overlay
      const prefPlacement =
        s.subtabsPlacement === "header" || s.subtabsPlacement === "overlay" ? s.subtabsPlacement : "auto";
      const neededTabsW =
        180 +
        subChildren.length * 116 +
        leftFileTabs.length * 114 +
        splitFileTabs.length * 114 +
        (splitFileTabs.length > 0 ? 52 : 0);
      const availForTabs = hdrW - 322;
      const splitRailMaxW = Math.max(140, Math.round(availForTabs * 0.4));
      const resolvedPlacement: "header" | "overlay" =
        extraTabsCount === 0
          ? "header"
          : prefPlacement === "overlay"
            ? "overlay"
            : prefPlacement === "header"
              ? "header"
              : availForTabs >= Math.min(neededTabsW, MIN_TABS_W + (splitFileTabs.length > 0 ? splitRailMaxW : 0))
                ? "header"
                : "overlay";
      setHeaderSubtabsMode(resolvedPlacement);

      // Manage frameless window overlay for keep-subtabs when in overlay placement (0 SIGWINCH)
      const hb = shared(HEADER_BOUNDS_KEY) as { x?: number; y?: number; width?: number } | null;
      const wantSubOverlay = resolvedPlacement === "overlay" && extraTabsCount > 0;
      const z = hostZoom();
      const subOvSig = wantSubOverlay
        ? `${tab.id}:${extraTabsCount}:${Math.round(hb?.x || 312)}:${Math.round(hb?.width || hdrW)}:${z}`
        : "";
      if (!checking() && !homeOpen && subOvSig !== this._lastSubtabsOverlaySig) {
        this._lastSubtabsOverlaySig = subOvSig;
        if (this._subtabsOverlayId) {
          closeOverlay(this._subtabsOverlayId);
          this._subtabsOverlayId = null;
        }
        if (wantSubOverlay) {
          this._subtabsOverlayId = openOverlay({
            mod: "keep-subtabs",
            kind: "popup",
            frame: "none",
            width: Math.max(320, Math.round(hb?.width ?? hdrW)),
            height: 36,
            at: {
              x: Math.round((hb?.x ?? (sideHidden ? 0 : 312)) * z),
              y: Math.round(46 * z),
            },
          });
        }
      }

      // Beside other tabs the main tab keeps its width; only the others scroll.
      const pinMain = resolvedPlacement === "header" && extraTabsCount > 0;
      const mainTabActive = !homeOpen && !shownAddr && fileStage.mode !== "file_full";

      const onHeaderFileWindowMove = (ev: any, c2: Context) => {
        if (!this._fileDragCandidate && !this._fileDragActive) return;
        if (ev.pressed_button !== "left") {
          this._fileDragCandidate = null;
          if (this._fileDragActive) {
            this._fileDragActive = null;
            c2?.notify?.();
          }
          return;
        }
        const zoom = hostZoom();
        if (this._fileDragCandidate && !this._fileDragActive) {
          const dist = Math.hypot(
            (ev.position.x - this._fileDragCandidate.startX) / zoom,
            (ev.position.y - this._fileDragCandidate.startY) / zoom
          );
          if (dist < 8) return;
          this._fileDragActive = {
            path: this._fileDragCandidate.path,
            machine: this._fileDragCandidate.machine,
            from: this._fileDragCandidate.from,
            dropZone: null,
          };
        }
        if (this._fileDragActive) {
          const px = ev.position.x / zoom;
          const py = ev.position.y / zoom;
          const hLeft = Number(hb?.x ?? (sideHidden ? 0 : 312));
          const hWidth = Number(hb?.width ?? hdrW);
          let nextZone: "right" | "bottom" | "merge" | null = null;
          if (this._fileDragActive.from === "split" && py <= 72 && px <= hLeft + hWidth * 0.55) {
            nextZone = "merge";
          } else if (py > 60) {
            if (px >= hLeft + hWidth * 0.54) nextZone = "right";
            else if (py >= 380) nextZone = "bottom";
          }
          if (nextZone !== this._fileDragActive.dropZone) {
            this._fileDragActive = { ...this._fileDragActive, dropZone: nextZone };
            c2?.notify?.();
          }
        }
      };

      const onHeaderFileWindowUp = (_ev: any, c2: Context) => {
        const active = this._fileDragActive;
        this._fileDragCandidate = null;
        this._fileDragActive = null;
        if (!active) return;
        if (active.dropZone === "right") {
          splitFileTab(tab.id, active.path, active.machine, "row");
        } else if (active.dropZone === "bottom") {
          splitFileTab(tab.id, active.path, active.machine, "col");
        } else if (active.dropZone === "merge") {
          unsplitFileTab(tab.id, active.path, active.machine);
        }
        c2?.notify?.();
      };

      const renderFileTabEl = (ft: OpenFileTab, idx: number, isSplitRail: boolean): Element => {
        const ext = fileExtensionOf(ft.name).toUpperCase();
        const ec = fileExtensionColor(c, ext.toLowerCase());
        const isActiveFile = homeOpen
          ? false
          : isSplitRail
            ? fileStage.mode === "split" &&
              fileStage.activeSplitPath === ft.path &&
              (fileStage.activeSplitMachine ?? null) === (ft.machine ?? null)
            : fileStage.mode === "file_full" &&
              fileStage.activePath === ft.path &&
              (fileStage.activeMachine ?? null) === (ft.machine ?? null);
        const tabIdStr = isSplitRail ? `hdr-split-filetab-${idx}` : `hdr-filetab-${idx}`;
        return zedTab(
          h_flex()
            .relative()
            .h_full()
            .pl(10)
            .pr(4)
            .gap(6)
            .flex_none()
            .items_center()
            .border_r_1()
            .border_color(c.border)
            .child(div().text_size(UI.fsMicro).font_semibold().text_color(ec).child(ext))
            .child(
              flexTruncateText(ft.name, {
                size: UI.fsSub,
                weight: "medium",
                flex: false,
                maxW: 136,
              })
            )
            .child(
              zedIconBtn(c, {
                id: `${tabIdStr}-close`,
                icon: "x",
                tip: t("common.close"),
                size: "sm",
                onClick: (_e, c2) => {
                  closeFileTab(tab.id, ft.path, ft.machine);
                  c2?.notify?.();
                },
              })
            ),
          {
            id: tabIdStr,
            variant: "document",
            label: ft.name,
            selected: isActiveFile,
            onMouseDownLeft: (ev, c2) => {
              c2?.stop_propagation?.();
              if (homeOpen) return;
              this._fileDragCandidate = {
                path: ft.path,
                machine: ft.machine ?? null,
                from: isSplitRail ? "split" : "left",
                startX: ev.position.x,
                startY: ev.position.y,
              };
            },
            onClick: (ev, c2) => {
              leaveHome();
              activateFileTab(tab.id, ft.path, ft.machine);
              if ((ev?.click_count ?? 0) >= 2 && ft.preview) {
                pinFileTab(tab.id, ft.path, ft.machine);
              }
              c2?.notify?.();
            },
          }
        );
      };

      const stripKeys = [
        ...subChildren.map((ch) => ch.address),
        ...leftFileTabs.map((ft) => fileTabKey(ft.path, ft.machine)),
      ];
      const activeStripKey =
        fileStage.mode === "file_full"
          ? fileTabKey(fileStage.activePath || "", fileStage.activeMachine)
          : shownAddr || "";
      const activeStripIdx = stripKeys.indexOf(activeStripKey);
      const threadChanged = tab.id !== this._stripTabId;
      if (threadChanged) {
        this._stripTabId = tab.id;
        this._tabWidths = {};
      }
      const revealSig = pinMain ? `${tab.id}:${activeStripKey}:${activeStripIdx}` : "";
      if (revealSig !== this._lastTabRevealSig) {
        this._lastTabRevealSig = revealSig;
        // Selecting the main tab leaves the strip where it is; another thread's strip starts at its first tab.
        if (pinMain && (activeStripIdx >= 0 || threadChanged)) {
          this._tabScroll?.scroll_to_item(Math.max(0, activeStripIdx));
          this.refreshTabStrip();
        }
      }
      const activeSplitIdx = splitFileTabs.findIndex(
        (ft) =>
          fileStage.mode === "split" &&
          fileStage.activeSplitPath === ft.path &&
          (fileStage.activeSplitMachine ?? null) === (ft.machine ?? null)
      );
      const splitRevealSig = resolvedPlacement === "header" ? `${tab.id}:${activeSplitIdx}` : "";
      if (splitRevealSig !== this._lastSplitRevealSig) {
        this._lastSplitRevealSig = splitRevealSig;
        if (splitRevealSig && activeSplitIdx >= 0) this._splitScroll?.scroll_to_item(activeSplitIdx);
      }
      const tabStrip = (tabs: Element[]): Element => {
        const widths = stripKeys.map((key) => this._tabWidths[key] || 0);
        const contentW = widths.reduce((sum, w) => sum + w, 0);
        const overflowing = this._tabSlotW > 0 && contentW > this._tabSlotW + 1;
        const from = Number(this._tabScroll?.offset().x) || 0;
        const to = from + this._tabSlotW - 2 * TAB_ARROW_W;
        // The tabs cut off at either edge, which the arrows bring in.
        let left = 0;
        let prev = -1;
        let next = -1;
        widths.forEach((w, i) => {
          if (left < from - 1) prev = i;
          if (next < 0 && left > from + 1 && left + w > to + 1) next = i;
          left += w;
        });
        const arrow = (dir: "left" | "right", target: number): Element =>
          zedIconBtn(c, {
            id: `hdr-tabs-${dir}`,
            icon: `chevron-${dir}`,
            tip: t(dir === "left" ? "subtabs.scrollLeftTip" : "subtabs.scrollRightTip"),
            flush: true,
            size: TAB_ARROW_W,
            disabled: target < 0,
            onClick: () => {
              this._tabScroll?.scroll_to_item(target);
              this.refreshTabStrip();
            },
          });
        return h_flex()
          .id("hdr-tabs-slot")
          .flex_initial()
          .min_w(0)
          .h_full()
          .items_center()
          .on_size_change((sz, c2) => {
            const w = (Number(sz?.width) || 0) / hostZoom();
            if (Math.abs(w - this._tabSlotW) <= 0.5) return;
            this._tabSlotW = w;
            c2?.notify?.();
          })
          .child(
            zedScrollRegion(
              h_flex()
                .flex_initial()
                .min_w(0)
                .h_full()
                .items_center()
                .overflow_x_scroll()
                .children(
                  tabs.map((tabEl, i) =>
                    div()
                      .id(`hdr-strip-${tab.id}-${stripKeys[i]}`)
                      .flex_none()
                      .h_full()
                      .on_size_change((sz, c2) => {
                        const w = (Number(sz?.width) || 0) / hostZoom();
                        if (Math.abs(w - (this._tabWidths[stripKeys[i]] || 0)) <= 0.5) return;
                        this._tabWidths[stripKeys[i]] = w;
                        c2?.notify?.();
                      })
                      .child(tabEl)
                  )
                ),
              "hdr-tabs-scroll",
              this._tabScroll,
              { trackScroll: true, onScrollWheel: () => this.refreshTabStrip() }
            )
          )
          .when(overflowing, (el) => el.child(arrow("left", prev)).child(arrow("right", next)));
      };

      const badge = info.badge;
      const since = badge ? threadStateSince(info) : null;
      const sinceTip = since ? t("header.statusSinceTip", { time: formatTimeClock(since, s.timestampFormat) }) : null;
      const pillW = badge ? 38 + labelWidth(badge.label) : 0;
      const stripMinW = pinMain && stripKeys.length > 0 ? 2 * TAB_ARROW_W + 96 : 0;
      const showPill = Boolean(
        badge && PILL_TONE[badge.id] && !isRenamingCur && room - pillW - stripMinW >= MIN_TITLE_W
      );
      if (showPill) room -= pillW;
      // The thread title keeps its own width first; the sub-agent names share what is left. All of it
      // comes from estimates and file tabs of fixed width, so it cannot flip when the strip scrolls.
      const fileTabsW =
        leftFileTabs.reduce((sum, ft) => sum + (this._tabWidths[fileTabKey(ft.path, ft.machine)] || 170), 0) +
        Math.min(splitRailMaxW, splitFileTabs.length * 170);
      const titleNeedW = Math.min(MAX_TITLE_W, 62 + labelWidth(info.title));
      const subNameW = subChildren.map((ch) => labelWidth(ch.name || ch.address));
      const subLeadW = subChildren.length > 0 ? BRANCH_MARK_W : 0;
      const subTextW = fairTextWidth(
        subNameW,
        room - titleNeedW - fileTabsW - subLeadW - subChildren.length * SUBTAB_CHROME_W,
        MIN_SUBTAB_TEXT_W,
        MAX_SUBTAB_TEXT_W
      );
      const tabsW = subNameW.reduce((sum, w) => sum + Math.min(w, subTextW) + SUBTAB_CHROME_W, fileTabsW + subLeadW);
      const titleMaxW = !pinMain
        ? MAX_TITLE_W
        : tight
          ? 140
          : Math.round(Math.max(230, Math.min(MAX_TITLE_W, room - tabsW)));
      const titleMinW = Math.min(MIN_TITLE_W, 62 + labelWidth(info.title), Math.max(60, room));

      const mainTabEl = isRenamingCur
        ? zedInputBar(c, {
            id: "hdr-rename-wrap",
            input: this._renameInput!,
            cx,
            onChrome: true,
            flex: true,
            minW: Math.min(RENAME_W, Math.max(120, room)),
            maxW: MAX_TITLE_W,
            h: 28,
            px: 6,
            gap: 4,
            textSize: UI.fsSub,
            trailing: [
              zedIconBtn(c, {
                id: "hdr-rename-ok",
                icon: "check",
                tip: t("common.confirm"),
                size: "sm",
                onClick: (_e, c2) => this.commitRename(c2),
              }),
              zedIconBtn(c, {
                id: "hdr-rename-cancel",
                icon: "x",
                tip: t("common.cancel"),
                size: "sm",
                onClick: (_e, c2) => this.cancelRename(c2),
              }),
            ],
            onKeyDown: (ev, c2) => {
              const nk = normalizeKey(ev);
              if (nk.key === "escape" && nk.unmodified) {
                c2?.stop_propagation?.();
                this.cancelRename(c2);
              }
            },
          })
        : zedTab(
            h_flex()
              .relative()
              .h_full()
              .when(!pinMain, (el) => el.flex_initial())
              .when(pinMain, (el) => el.flex_none())
              .min_w(titleMinW)
              .max_w(titleMaxW)
              .overflow_hidden()
              .px(tight ? 6 : 12)
              .gap(tight ? 4 : 8)
              .items_center()
              .border_l_1()
              .border_r_1()
              .border_color(c.border)
              .tooltip(
                [
                  showPill && !homeOpen ? null : badge?.label,
                  showPill && !homeOpen ? null : sinceTip,
                  tipWithKey(t("header.renameThread"), "keep-header.rename_thread"),
                ]
                  .filter(Boolean)
                  .join(" · ")
              )
              .child(
                agentAndStatus(
                  renderAgentIcon(info.agent, TAB_ICON, { c }),
                  activityGlyph(c, info.badge?.id, { unread: Boolean(info.unread), id: "hdr-activity" })
                ).id("hdr-thread-agent")
              )
              .child(
                flexTruncateText(info.title, {
                  size: UI.fsSub,
                  weight: "medium",
                  flex: false,
                })
              ),
            {
              id: "hdr-thread-title-btn",
              variant: "document",
              label: info.title,
              selected: mainTabActive,
              stopProp: true,
              onClick: (_ev, c2) => {
                leaveHome();
                if (fileStage.mode === "file_full") setFileStageMode(tab.id, "terminal_full");
                if (shownAddr) showSubAgent(tab.id, null);
                // An opened file takes the keyboard by itself; the terminal has to be given it.
                if (homeOpen) focusThreadContent(tab.id);
                c2?.notify?.();
              },
              onDoubleClick: (_ev, c2) => this.startRename(tab.id, c2),
            }
          );

      return (
        h_flex()
          .id("keep-header-root")
          .size_full()
          .pl(sideHidden ? padL : 0)
          .pr(isRenamingCur && !w?.buttons ? UI.inset : 0)
          .items_center()
          .justify_between()
          .gap(compactXs ? 6 : 8)
          .overflow_hidden()
          .on_size_change(onHdrSize)
          .bg(c.chrome)
          // Left + Center: Project Crumb + Unified 46px Left Rail + Right Split Rail
          .child(
            zedReorderStrip(
              h_flex()
                .items_center()
                .flex_1()
                .min_w(0)
                .h_full()
                .overflow_hidden()
                .when(sideHidden, (el) =>
                  el.child(
                    zedIconBtn(c, {
                      id: "hdr-show-sidebar",
                      flush: true,
                      icon: "sidebar",
                      tip: tipWithKey(t("header.showSidebar"), "keep-header.toggle_sidebar"),
                      quiet,
                      onClick: (_e, cx) => toggleLeftSidebar(cx),
                    })
                  )
                )
                .when(Boolean(waitingPill), (el) => el.child(div().flex_none().px(8).child(waitingPill!)))
                .child(
                  // The project's tab stands directly beside the thread's.
                  h_flex()
                    .flex_1()
                    .min_w(0)
                    .h_full()
                    .overflow_hidden()
                    .child(
                      this.projectTab(c, {
                        ...tabState,
                        name: crumbName,
                        nameMaxW: showCrumbName ? crumbMaxW : 0,
                        project: crumbProj ?? { ...proj, faviconMachine: proj.machine ?? null },
                        isScratch: !homeProj && Boolean(proj.isScratch),
                        onOpen: () => {
                          if (proj.isScratch) openNewThreadDialog({ isScratch: true, machine: sp.machine ?? null });
                          else {
                            openProjectHome(crumbProj?.projectId || proj.persistedKey || proj.key, {
                              bindingKey: bindingPrefKey(sp.machine ?? null, proj.root || proj.folder),
                              prevTabId: tab.id,
                            });
                          }
                        },
                      })
                    )
                    .child(
                      h_flex()
                        .id("hdr-tabs-rails")
                        .flex_1()
                        .min_w(0)
                        .h_full()
                        .items_center()
                        .justify_between()
                        .overflow_hidden()
                        .child(
                          h_flex()
                            .id("hdr-left-rail")
                            .flex_1()
                            .min_w(0)
                            .h_full()
                            .items_center()
                            .overflow_hidden()
                            .child(mainTabEl)
                            .when(resolvedPlacement === "header" && stripKeys.length > 0, (rail) =>
                              rail.child(
                                tabStrip([
                                  ...subChildren.map((ch, idx) => {
                                    const active =
                                      !homeOpen && shownAddr === ch.address && fileStage.mode !== "file_full";
                                    const running = isSubAgentRunning(ch);
                                    const hovered = this._hoveredSubtab === ch.address;
                                    const subTab = zedTab(
                                      h_flex()
                                        .relative()
                                        .h_full()
                                        .px(10)
                                        .gap(6)
                                        .flex_none()
                                        .items_center()
                                        .border_r_1()
                                        .border_color(c.border)
                                        .child(
                                          agentAndStatus(
                                            ch.agent
                                              ? renderAgentIcon(agentMeta(ch.agent, c), TAB_ICON, { c })
                                              : renderAgentIcon(info.agent, TAB_ICON, { c, colorOverride: c.muted }),
                                            activityGlyph(c, ch.status)
                                          )
                                        )
                                        .child(
                                          flexTruncateText(ch.name || ch.address, {
                                            size: UI.fsSub,
                                            weight: "medium",
                                            flex: false,
                                            maxW: subTextW,
                                          })
                                        )
                                        .child(
                                          // Over the end of the name, so that the name has the whole tab at rest.
                                          h_flex()
                                            .absolute()
                                            .top(0)
                                            .bottom(0)
                                            .right(0)
                                            .px(4)
                                            .items_center()
                                            .bg(active ? c.canvas : c.hover)
                                            .opacity(hovered ? 1 : 0)
                                            .child(
                                              zedHoverGroup(`hdr-subtab-${idx}`, () =>
                                                zedIconBtn(c, {
                                                  id: `hdr-subtab-${idx}-kill`,
                                                  icon: running ? "circle-stop" : "x",
                                                  tip: t(running ? "subtabs.killTip" : "subtabs.closeTip"),
                                                  size: "sm",
                                                  confirmRequired: true,
                                                  onClick: (_e, c2) => {
                                                    stopSubAgent(tab.id, ch);
                                                    c2?.notify?.();
                                                  },
                                                })
                                              )
                                            )
                                        ),
                                      {
                                        id: `hdr-subtab-${idx}`,
                                        variant: "document",
                                        label: ch.name || ch.address,
                                        selected: active,
                                        onHover: (over, c2) => {
                                          const next = over ? ch.address : null;
                                          if (
                                            this._hoveredSubtab === next ||
                                            (!over && this._hoveredSubtab !== ch.address)
                                          )
                                            return;
                                          this._hoveredSubtab = next;
                                          c2?.notify?.();
                                        },
                                        onClick: (_e, c2) => {
                                          leaveHome();
                                          if (fileStage.mode === "file_full") setFileStageMode(tab.id, "terminal_full");
                                          if (homeOpen) focusThreadContent(tab.id);
                                          showSubAgent(tab.id, ch.address);
                                          c2?.notify?.();
                                        },
                                      }
                                    );
                                    return idx > 0
                                      ? subTab
                                      : h_flex()
                                          .h_full()
                                          .flex_none()
                                          .child(branchMark(c, "hdr-subtabs-branch"))
                                          .child(subTab);
                                  }),
                                  ...leftFileTabs.map((ft, idx) => renderFileTabEl(ft, idx, false)),
                                ])
                              )
                            )
                            .when(showPill && !homeOpen, (el) => {
                              const pill = {
                                id: "hdr-status-pill",
                                label: badge.label,
                                tone: PILL_TONE[badge.id],
                                tooltip: sinceTip,
                              };
                              return el.child(
                                div()
                                  .flex_none()
                                  .ml(8)
                                  .child(
                                    badge.id === "awaiting_children"
                                      ? zedPill(c, { ...pill, icon: "spinner", spin: true })
                                      : zedPill(c, {
                                          ...pill,
                                          dot: true,
                                          pulseDot: badge.id === "pending_approval" || badge.id === "awaiting_input",
                                        })
                                  )
                              );
                            })
                        )
                        .when(resolvedPlacement === "header" && splitFileTabs.length > 0, (rails) =>
                          rails.child(
                            zedScrollRegion(
                              h_flex()
                                .flex_none()
                                .max_w(splitRailMaxW)
                                .overflow_x_scroll()
                                .h_full()
                                .items_center()
                                .border_l_1()
                                .border_color(c.borderStrong)
                                .children(splitFileTabs.map((ft, idx) => renderFileTabEl(ft, idx, true))),
                              "hdr-split-rail",
                              this._splitScroll,
                              { trackScroll: true }
                            )
                          )
                        )
                    )
                ),
              {
                id: "hdr-drag-strip",
                items: fileStage.files.map((ft) => ({ key: fileTabKey(ft.path, ft.machine), label: ft.name })),
                onReorder: (fromKey, toKey, after) => {
                  reorderFileTabs(tab.id, fromKey, toKey, after);
                },
                onWindowMouseMove: onHeaderFileWindowMove,
                onWindowMouseUp: onHeaderFileWindowUp,
              }
            )
          )
          // Right: Handoff chip + icon toolbar, full height to the window's edge. They act on the thread, which
          // Project home covers.
          .when(!isRenamingCur && !homeOpen, (root) =>
            root.child(
              h_flex()
                .flex_none()
                .h_full()
                .items_center()
                .when(canAwait, (el) =>
                  el.child(
                    div()
                      .id("hdr-await-wrap")
                      .h_full()
                      .child(
                        zedIconBtn(c, {
                          id: "hdr-await-children",
                          flush: true,
                          icon: "hourglass",
                          tip: info.isAwaitingChildren ? t("sidebar.stopAwaitChildren") : t("sidebar.awaitChildren"),
                          active: Boolean(info.isAwaitingChildren),
                          activeBg: c.workingSurface,
                          activeColor: c.working,
                          onClick: () => awaitChildrenThread(tab.id, !info.isAwaitingChildren),
                        })
                      )
                  )
                )
                .child(
                  (() => {
                    if (activeHo) {
                      const isFailed = activeHo.status === "failed";
                      const canCancel = !isFailed && activeHo.stageIdx < 3 && !activeHo.commitLocked;
                      const pct = Math.max(0, Math.min(100, Math.round(activeHo.stagePct || 0)));
                      const activeHandoffLabel = isFailed
                        ? t("toast.handoffFailed", { target: handoffTargetMention(activeHo) })
                        : activeHo.commitLocked || activeHo.stageIdx >= 3
                          ? t("handoff.stage3")
                          : `${t("header.handoffInProgress")} ${pct}%`;
                      return zedInteractive(
                        h_flex()
                          .flex_none()
                          .h_full()
                          .rounded(0)
                          .bg(isFailed ? c.errorSurface : c.accentSurface)
                          .items_center()
                          .gap(6)
                          .pl(8)
                          .pr(canCancel ? 0 : 8)
                          .tooltip(t("handoff.frozenBannerTitle", { target: handoffTargetMention(activeHo) }))
                          .child(
                            svg(I(isFailed ? "alert-circle" : "spinner"))
                              .size(UI.iconSm)
                              .flex_none()
                              .text_color(isFailed ? c.error : c.accentText)
                              .when(!isFailed, (x) => x.spin(900))
                          )
                          .child(
                            div()
                              .text_size(UI.fsSub)
                              .font_medium()
                              .text_color(isFailed ? c.error : c.accentText)
                              .child(activeHandoffLabel)
                          )
                          .when(canCancel, (x) =>
                            x.child(
                              zedIconBtn(c, {
                                id: "hdr-handoff-cancel",
                                icon: "x",
                                tip: t("handoff.cancelBtn"),
                                flush: true,
                                size: UI.iconBtn,
                                color: c.accentText,
                                onClick: () => {
                                  handoffCancel(activeHo.id).catch(() => {});
                                },
                              })
                            )
                          ),
                        {
                          id: "hdr-handoff-btn",
                          role: "region",
                          label: activeHandoffLabel,
                          cursorPointer: false,
                          stopProp: true,
                        }
                      );
                    }
                    // Idle machine switcher now lives in the permanent 26px keep-statusbar (sb-machine-btn).
                    return div();
                  })()
                )
                .child(
                  h_flex()
                    .id("hdr-state-track")
                    .flex_none()
                    .h_full()
                    .rounded(0)
                    .when(Boolean(primaryBtn), (el) => el.child(primaryBtn!))
                    .when(!tight, (row) =>
                      row.child(
                        zedIconBtn(c, {
                          id: "hdr-pin",
                          flush: true,
                          icon: ACTION_ICON.pin,
                          tip: tipWithKey(
                            info.pinned ? t("sidebar.unpinThread") : t("sidebar.pinThread"),
                            "keep-header.toggle_pin"
                          ),
                          active: info.pinned,
                          quiet,
                          onClick: () => (info.pinned ? unpinThread(tab.id) : pinThread(tab.id)),
                        })
                      )
                    )
                    .when(!tight, (row) =>
                      row.child(
                        zedIconBtn(c, {
                          id: "hdr-snooze",
                          flush: true,
                          icon: ACTION_ICON.snooze,
                          tip: tipWithKey(
                            info.snoozedActive ? t("sidebar.wakeSnoozedThread") : t("sidebar.snoozeThread"),
                            "keep-header.open_snooze"
                          ),
                          active: info.snoozedActive,
                          open: activePopupTrigger === "hdr-snooze",
                          quiet,
                          onMouseDown: (ev) => {
                            this._snoozePress = capturePopupTriggerPress("hdr-snooze", ev);
                          },
                          onClick: () => {
                            if (info.snoozedActive) {
                              wakeThread(tab.id);
                            } else {
                              toggleAnchoredPopup({
                                triggerId: "hdr-snooze",
                                pressState: this._snoozePress,
                                mod: "keep-snooze",
                                width: UI.popupSnoozeW,
                                align: "right",
                                props: { tabId: tab.id, title: info.title },
                              });
                              this._snoozePress = null;
                            }
                          },
                        })
                      )
                    )
                    .when(!primaryBtn || info.snoozedActive, (el) =>
                      el.child(
                        zedIconBtn(c, {
                          id: "hdr-settle",
                          flush: true,
                          icon: info.settled ? ACTION_ICON.unsettle : ACTION_ICON.settle,
                          tip: tipWithKey(
                            info.settled ? t("sidebar.unsettleThread") : t("sidebar.settleThread"),
                            "keep-header.toggle_settle"
                          ),
                          quiet,
                          onClick: () => requestSettleThread(tab.id, !info.settled, "manual"),
                        })
                      )
                    )
                    .when(Boolean(info.detachedFromTab), (el) =>
                      el.child(
                        zedIconBtn(c, {
                          id: "hdr-reattach",
                          flush: true,
                          icon: "corner-down-left",
                          tip: t("header.reattachChild"),
                          quiet,
                          onClick: () => reattachThread(tab.id),
                        })
                      )
                    )
                )
                .child(zedVRule(c, { mx: 0 }).id("hdr-state-divider"))
                .when(!compactXs, (el) =>
                  el.child(
                    zedIconBtn(c, {
                      id: "hdr-split-term",
                      flush: true,
                      icon: "terminal",
                      tip: t("header.splitDown"),
                      quiet,
                      disabled: info.isUnloaded,
                      onClick: () => {
                        if (info.isUnloaded) return;
                        const lead = tabPanes.find((p) => p.terminal)?.pane || tabPanes[0]?.pane;
                        if (lead) run("pane.split", { direction: "down", pane: lead });
                        else run("pane.split", { direction: "down" });
                      },
                    })
                  )
                )
                .child(
                  zedIconBtn(c, {
                    id: "hdr-panel-toggle",
                    flush: true,
                    icon: "panel-right",
                    tip: tipWithKey(t("header.togglePanel"), "keep-header.toggle_panel"),
                    active: panelOpen,
                    quiet,
                    onClick: (_e, cx) => toggleRightPanel(panelTab || "diff", cx),
                  })
                )
                .child(
                  zedIconBtn(c, {
                    id: "hdr-more",
                    icon: "more-horizontal",
                    tip: compactXs ? t("header.moreActionsTip") : t("header.threadActions"),
                    open: activePopupTrigger === "hdr-more",
                    quiet,
                    flush: true,
                    onMouseDown: (ev) => {
                      this._morePress = capturePopupTriggerPress("hdr-more", ev);
                    },
                    onClick: () => {
                      toggleAnchoredPopup({
                        triggerId: "hdr-more",
                        pressState: this._morePress,
                        mod: "keep-context-menu",
                        width: UI.popupMenuW,
                        align: "right",
                        props: { tabId: tab.id, spaceId: sp.id },
                      });
                      this._morePress = null;
                    },
                  })
                )
            )
          )
          .when(Boolean(w?.buttons), (el) => el.child(this.winControls(c, w)!))
      );
    }, this._scope);
  }
}
