import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Context, Element } from "gpui-kit";
import { h_flex, InputState } from "gpui-base";
import {
  spaces,
  panes,
  agents,
  focused,
  run,
  layout,
  terminals,
  nextCommand,
  window as hostWindow,
  checking,
  setShared,
} from "herdr";
import {
  C,
  I,
  UI,
  renderAgentIcon,
  renderProjectIcon,
  getState,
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
  openExternalUrl,
  openNewThreadDialog,
  openPrsDialog,
  openProjectHome,
  closeProjectHome,
  isProjectHomeOpen,
  findUnifiedProjectByKey,
  getUnifiedProjects,
  bindingPrefKey,
  canonicalComparePath,
  getRememberedRightPanelTab,
  capturePopupTriggerPress,
  toggleAnchoredPopup,
  closeActivePopup,
  openHandoffPopup,
  getActiveHandoffForTab,
  handoffCancel,
  formatLocalMachineScope,
  getLocalHostLabel,
  zedIconBtn,
  zedBtn,
  zedInputBar,
  zedPill,
  t,
  withFrameSnapshot,
  frameShared as shared,
  frameHostSettings as hostSettings,
  createViewScope,
  zedInteractive,
  flexTruncateText,
  normalizeKey,
  trackInputFocus,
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
  getDaemonStatus,
  getDaemonPeers,
  sortTrackedPrs,
  prVisual,
  trackedPrTooltip,
  prRepoName,
  type TrackedPr,
  hostZoom,
} from "../../src/keep_core.ts";
import type { ActivePopupState, KeepCx, ThemePalette, ViewScope } from "../../src/keep_types.ts";

export default class KeepHeader extends View {
  _closed!: boolean;
  _focusHoldActive!: boolean;
  _asyncCx!: AsyncContext | null;
  _cancelFocusRetainTimer!: (() => void) | null;
  _scope!: ViewScope | null;
  _snoozePress!: ReturnType<typeof capturePopupTriggerPress> | null;
  _handoffPress!: ReturnType<typeof capturePopupTriggerPress> | null;
  _morePress!: ReturnType<typeof capturePopupTriggerPress> | null;
  _lastSyncSig!: string;
  _lastCollapseAt!: number;
  _renameTabId!: string | null;
  _renameInput!: InputState | null;
  headerBucket!: "xs" | "sm" | "md";

  close() {
    this._closed = true;
    this._focusHoldActive = false;
    this._asyncCx = null;
    this._cancelFocusRetainTimer?.();
    this._cancelFocusRetainTimer = null;
    stopDaemonSync({ disconnect: true });
    this._renameInput?.release?.();
    this._renameInput = null;
    this._renameTabId = null;
    this._scope?.close();
    this._scope = null;
  }

  init(_props: Record<string, any> | undefined, cx: AsyncContext) {
    this._closed = false;
    this._focusHoldActive = false;
    this._asyncCx = null;
    this._cancelFocusRetainTimer = null;
    this._scope = createViewScope(this, cx, { modName: "keep-header", slot: "header" });
    this._snoozePress = null;
    this._handoffPress = null;
    this._morePress = null;
    this._lastSyncSig = "";
    this._lastCollapseAt = 0;
    this._renameTabId = null;
    this._renameInput = null;
    this.headerBucket = "md";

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
          if (cmd === "toggle_sidebar") {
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
      this._renameInput = trackInputFocus(InputState.new({ placeholder: t("header.renamePlaceholder") }), {
        initialFocused: true,
      });
      this._renameInput.on("submit", (_e, c2) => this.commitRename(c2));
    }
    this._renameTabId = tabId;
    this._renameInput.set_value(curTitle);
    setInputFocusTracked(this._renameInput, true);
    this._renameInput.focus();
    cx?.notify?.();
  }

  commitRename(cx: KeepCx | null = null) {
    const tabId = this._renameTabId;
    if (!tabId || !this._renameInput) return;
    const val = String(this._renameInput.value() || "").trim();
    this._renameTabId = null;
    this._renameInput?.release?.();
    this._renameInput = null;
    renameThread(tabId, val);
    const tp = panes().find((p) => p.tab === tabId && p.terminal)?.pane || panes().find((p) => p.tab === tabId)?.pane;
    if (tp) run("pane.focus", { pane: tp });
    cx?.notify?.();
  }

  cancelRename(cx: KeepCx | null = null) {
    if (!this._renameTabId && !this._renameInput) return;
    const tabId = this._renameTabId;
    this._renameTabId = null;
    this._renameInput?.release?.();
    this._renameInput = null;
    const tp = tabId
      ? panes().find((p) => p.tab === tabId && p.terminal)?.pane || panes().find((p) => p.tab === tabId)?.pane
      : null;
    if (tp) run("pane.focus", { pane: tp });
    cx?.notify?.();
  }

  winControls(c: ThemePalette, w: ReturnType<typeof hostWindow>): Element | null {
    if (!w?.buttons) return null;
    const onMin = () => run("window.minimize");
    const onMax = () => run("window.maximize");
    return h_flex()
      .flex_none()
      .gap(2)
      .items_center()
      .child(div().h(16).mx(4).border_l(1).border_color(c.border))
      .child(
        zedInteractive(
          div()
            .w(30)
            .h(28)
            .rounded(0)
            .flex()
            .items_center()
            .justify_center()
            .text_size(UI.fsBody)
            .text_color(c.muted)
            .hover((sh) => sh.bg(c.hover).text_color(c.fg))
            .child("−"),
          {
            id: "hdr-win-min",
            role: "button",
            label: "Minimize window",
            stopProp: true,
            onClick: onMin,
          }
        )
      )
      .child(
        zedInteractive(
          div()
            .w(30)
            .h(28)
            .rounded(0)
            .flex()
            .items_center()
            .justify_center()
            .text_size(UI.fsControl)
            .text_color(c.muted)
            .hover((sh) => sh.bg(c.hover).text_color(c.fg))
            .child(w.maximized ? "❐" : "□"),
          {
            id: "hdr-win-max",
            role: "button",
            label: w.maximized ? "Restore window" : "Maximize window",
            stopProp: true,
            onClick: onMax,
          }
        )
      )
      .child(
        zedIconBtn(c, {
          id: "hdr-win-close",
          icon: "x",
          tip: t("header.closeWindow"),
          size: 28,
          iconSize: 14,
          confirmRequired: true,
          onClick: () => run("window.close"),
        })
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
        const subTabsNode = findLayoutNode(lTree?.root || lTree, "sub-tabs");
        const bannerNode = findLayoutNode(lTree?.root || lTree, "banner");
        const termColNode = findLayoutNode(lTree?.root || lTree, "terminal-col");
        const fileStageNode = findLayoutNode(lTree?.root || lTree, "file-stage");
        const fileBottomNode = findLayoutNode(lTree?.root || lTree, "file-stage-bottom");
        const resolvedFocusTabId = resolveFocusedTab(f, allSpaces).tabId || "";
        const activeFileStageSig = resolvedFocusTabId ? fileStageSignature(getThreadFileStage(resolvedFocusTabId)) : "";
        const stateRev = Number(shared("keep.stateRev")) || 0;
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
          subTabsNode ? (subTabsNode.hidden ? "1" : "0") : "none",
          bannerNode ? (bannerNode.hidden ? "1" : "0") : "none",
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
          dPeers.map((p) => `${p?.core_id || ""}:${p?.state || ""}:${p?.protocol_mismatch ? 1 : 0}`).join(","),
          JSON.stringify(shared("keep.machineHomes") || {}),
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
        if (syncSig !== this._lastSyncSig) {
          this._lastSyncSig = syncSig;
          syncSessionNotices();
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
            const prevRev = Number(shared("keep.stateRev")) || 0;
            const prevOutbox = JSON.stringify(shared("keep.rpcOutbox") || []);
            const prevFlight = JSON.stringify(shared("keep.rpcActionFlight") || []);
            sweepUiFlightHints();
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
            }
            const nextRev = Number(shared("keep.stateRev")) || 0;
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
        this._renameInput?.release?.();
        this._renameInput = null;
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
        const prevHdrW = Number(shared("keep.hdrW") || 0);
        if (roundedW > 0 && (prevHdrW === 0 || Math.abs(roundedW - prevHdrW) >= 16)) {
          setShared("keep.hdrW", roundedW);
        }
        const nextB: "xs" | "sm" | "md" = wLog < 540 ? "xs" : wLog < 680 ? "sm" : "md";
        const changed = nextB !== this.headerBucket;
        if (changed) this.headerBucket = nextB;

        const curSideW = Number(shared("keep.sideW")) || 0;
        const layoutSidePx = Number(findLayoutNode(lTree?.root || lTree, "sidebar")?.px) || 0;
        const totalW = sideHidden ? wLog : wLog + (curSideW > 0 ? curSideW : layoutSidePx || 312);
        const ready = wLog > 0 && (sideHidden || curSideW > 0);
        const now = Date.now();
        if (!checking() && ready && now - (this._lastCollapseAt || 0) >= 200) {
          if (!sideHidden && panelOpen && totalW < 960) {
            this._lastCollapseAt = now;
            run("layout.hide", { id: "panel" });
          } else if (panelOpen && wLog <= 560) {
            this._lastCollapseAt = now;
            run("layout.resize", { id: "panel", px: Math.max(200, Math.round(wLog * 0.4)) });
          }
        }
        if (changed) {
          c2?.notify?.();
        }
      };
      const compactXs = this.headerBucket === "xs";
      const compactSm = this.headerBucket === "sm" || compactXs;

      if (isProjectHomeOpen(st)) {
        const homeProj = findUnifiedProjectByKey(st.ui.projectHomeKey, st, allSpaces);
        const prevTabId = st.ui.projectHomePrevTabId || null;
        const prevMeta = prevTabId ? lookupSessionView(st.sessions, prevTabId) : null;
        const prevTabObj = prevTabId ? allSpaces.flatMap((x) => x.tabs || []).find((tb) => tb.id === prevTabId) : null;
        const backLabel = prevMeta?.title || prevTabObj?.name || t("projectHome.backToThread");
        const hasBackTarget = Boolean(prevTabId && prevTabObj);
        const seenPrUrls = new Set<string>();
        const projPrCount = homeProj
          ? Object.values(st.prCache || {}).filter((pr) => {
              if (!pr || pr.none || String(pr.state || "").toUpperCase() !== "OPEN") return false;
              const prM = pr.machine ?? null;
              const prRoot = pr.root ? canonicalComparePath(pr.root, prM) : "";
              const matchesBinding = homeProj.bindings.some(
                (b) => (b.machine ?? null) === prM && b.root && prRoot === canonicalComparePath(b.root, prM)
              );
              if (!matchesBinding) return false;
              const urlKey = String(pr.url || pr.number || "")
                .trim()
                .replace(/\/+$/, "")
                .toLowerCase();
              if (!urlKey || seenPrUrls.has(urlKey)) return false;
              seenPrUrls.add(urlKey);
              return true;
            }).length
          : 0;
        return h_flex()
          .id("keep-header-root")
          .size_full()
          .pl(padL)
          .pr(12)
          .items_center()
          .justify_between()
          .gap(10)
          .overflow_hidden()
          .on_size_change(onHdrSize)
          .bg(c.canvas)
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .flex_1()
              .min_w(0)
              .overflow_hidden()
              .when(sideHidden, (el) =>
                el.child(
                  zedIconBtn(c, {
                    id: "hdr-show-sidebar",
                    icon: "sidebar",
                    tip: tipWithKey(t("header.showSidebar"), "keep-header.toggle_sidebar"),
                    quiet,
                    onClick: (_e, cx) => toggleLeftSidebar(cx),
                  })
                )
              )
              .when(hasBackTarget, (el) =>
                el.child(
                  h_flex()
                    .flex_initial()
                    .min_w(0)
                    .max_w(compactXs ? 140 : compactSm ? 200 : 280)
                    .overflow_hidden()
                    .child(
                      zedBtn(c, {
                        id: "ph-back-btn",
                        label: backLabel,
                        icon: "chevron-left",
                        variant: "ghost",
                        size: "xs",
                        onClick: () => closeProjectHome(),
                      })
                    )
                )
              )
          )
          .child(
            h_flex()
              .flex_none()
              .gap(6)
              .items_center()
              .when(!compactXs && Boolean(homeProj?.remote?.slug), (el) =>
                el.child(
                  zedBtn(c, {
                    id: "ph-remote-link",
                    label: homeProj!.remote!.slug,
                    icon: "external-link",
                    variant: "ghost",
                    size: "xs",
                    onClick: (_e, c2) => {
                      c2?.stop_propagation?.();
                      if (homeProj?.remote?.url) openExternalUrl(homeProj.remote.url, c2);
                    },
                  })
                )
              )
              .when(!compactXs && projPrCount > 0, (el) =>
                el.child(
                  zedBtn(c, {
                    id: "ph-hdr-prs",
                    label: t("projectHome.openPrsCount", { n: projPrCount }),
                    icon: "git-pull-request",
                    variant: "ghost",
                    size: "xs",
                    onClick: (_e, c2) => {
                      c2?.stop_propagation?.();
                      openPrsDialog({ projectId: homeProj?.projectId || null });
                    },
                  })
                )
              )
              .when(Boolean(w?.buttons), (el) => el.child(this.winControls(c, w)!))
          );
      }

      if (!sp || !tab) {
        return h_flex()
          .id("keep-header-root")
          .size_full()
          .pl(padL)
          .pr(12)
          .items_center()
          .justify_between()
          .overflow_hidden()
          .on_size_change(onHdrSize)
          .bg(c.chrome)
          .child(
            h_flex()
              .gap(8)
              .items_center()
              .when(sideHidden, (el) =>
                el.child(
                  zedIconBtn(c, {
                    id: "hdr-show-sidebar",
                    icon: "sidebar",
                    tip: tipWithKey(t("header.showSidebar"), "keep-header.toggle_sidebar"),
                    quiet,
                    onClick: (_e, cx) => toggleLeftSidebar(cx),
                  })
                )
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

      let badgeTone = "neutral";
      if (info.badge?.id === "pending_approval") badgeTone = "blocked";
      else if (info.badge?.id === "awaiting_input") badgeTone = "indigo";
      else if (info.badge?.id === "working" || info.badge?.id === "awaiting_children") badgeTone = "working";
      else if (info.badge?.id === "failed") badgeTone = "error";
      else if (info.badge?.id === "plan_ready") badgeTone = "violet";
      else if (info.badge?.id === "completed") badgeTone = "done";

      let primaryBtn: Element | null = null;
      if (s.uxGroupAttention && !compactXs) {
        const btnMinW = compactSm ? null : 92;
        if (info.snoozedActive) {
          primaryBtn = zedBtn(c, {
            id: "hdr-primary-act",
            label: t("common.wakeNow"),
            icon: "bell",
            variant: "warn",
            minW: btnMinW,
            onClick: () => wakeThread(tab.id),
          });
        } else if (info.settled) {
          primaryBtn = zedBtn(c, {
            id: "hdr-primary-act",
            label: t("common.unsettle"),
            icon: "rotate-ccw",
            variant: "primary",
            minW: btnMinW,
            onClick: () => requestSettleThread(tab.id, false, "manual"),
          });
        } else {
          primaryBtn = zedBtn(c, {
            id: "hdr-primary-act",
            label: t("common.settle"),
            icon: "circle-check",
            variant: "default",
            minW: btnMinW,
            onClick: () => requestSettleThread(tab.id, true, "manual"),
          });
        }
      }

      const isRenamingCur = this._renameTabId === tab.id && Boolean(this._renameInput);

      return (
        h_flex()
          .id("keep-header-root")
          .size_full()
          .pl(padL)
          .pr(12)
          .items_center()
          .justify_between()
          .gap(compactXs ? 6 : 10)
          .overflow_hidden()
          .on_size_change(onHdrSize)
          .bg(c.chrome)
          // Left: Breadcrumb + metadata pills
          .child(
            h_flex()
              .gap(compactXs ? 4 : 7)
              .items_center()
              .flex_1()
              .min_w(0)
              .overflow_hidden()
              .when(sideHidden, (el) =>
                el.child(
                  zedIconBtn(c, {
                    id: "hdr-show-sidebar",
                    icon: "sidebar",
                    tip: tipWithKey(t("header.showSidebar"), "keep-header.toggle_sidebar"),
                    quiet,
                    onClick: (_e, cx) => toggleLeftSidebar(cx),
                  })
                )
              )
              .when(Boolean(sp.machine), (el) =>
                el.child(zedPill(c, { label: sp.machine!, icon: "server", tone: "accent" }))
              )
              .child(
                (() => {
                  const crumbProj = !proj.isScratch
                    ? findUnifiedProjectByKey(proj.persistedKey || proj.key, st, allSpaces)
                    : null;
                  const crumbName = proj.isScratch
                    ? t("common.noProject")
                    : crumbProj?.name || proj.name || sp.name || t("common.project");
                  const onCrumbClick = () => {
                    if (proj.isScratch) {
                      openNewThreadDialog({ isScratch: true, machine: sp.machine ?? null });
                    } else {
                      openProjectHome(crumbProj?.projectId || proj.persistedKey || proj.key, {
                        bindingKey: bindingPrefKey(sp.machine ?? null, proj.root || proj.folder),
                        prevTabId: tab.id,
                      });
                    }
                  };
                  return zedInteractive(
                    h_flex()
                      .when(!compactSm, (el) => el.flex_none())
                      .when(compactSm, (el) => el.flex_initial().min_w(compactXs ? 24 : 56))
                      .overflow_hidden()
                      .h(32)
                      .gap(compactXs ? 4 : 7)
                      .items_center()
                      .px(compactXs ? 4 : 8)
                      .hover((sh) => sh.bg(c.hover))
                      .tooltip(proj.isScratch ? t("header.newThreadScratchTip") : t("projectHome.openTip"))
                      .child(
                        renderProjectIcon(crumbName, {
                          isScratch: Boolean(proj.isScratch),
                          size: 16,
                          c,
                          showFavicons: s.showRepoFavicons !== false,
                          color: crumbProj?.color || proj.color,
                          faviconPath: crumbProj?.faviconPath || proj.faviconPath,
                          faviconMachine: crumbProj?.faviconMachine ?? proj.machine ?? null,
                          icon: crumbProj?.icon || proj.icon || null,
                          seed:
                            crumbProj?.repoIdentity ||
                            crumbProj?.projectId ||
                            proj.persistedKey ||
                            proj.key ||
                            crumbName,
                        })
                      )
                      .child(
                        flexTruncateText(crumbName, {
                          size: UI.fsBody,
                          color: c.muted,
                          flex: false,
                          maxW: compactXs ? 64 : compactSm ? 112 : 172,
                        })
                      ),
                    {
                      id: "hdr-project-crumb",
                      role: "button",
                      label: crumbName,
                      stopProp: true,
                      onClick: () => onCrumbClick(),
                    }
                  );
                })()
              )
              .child(div().flex_none().text_size(UI.fsBody).text_color(c.dim).child("/"))
              .when(!compactXs, (el) =>
                el.child(
                  div()
                    .id("hdr-thread-agent")
                    .flex_none()
                    .flex()
                    .items_center()
                    .justify_center()
                    .tooltip(info.agent?.name || "Terminal")
                    .child(renderAgentIcon(info.agent, 16, { c }))
                )
              )
              .when(isRenamingCur, (el) =>
                el.child(
                  zedInputBar(c, {
                    id: "hdr-rename-wrap",
                    input: this._renameInput!,
                    cx,
                    flex: true,
                    minW: 80,
                    maxW: 260,
                    h: 28,
                    px: 6,
                    gap: 4,
                    textSize: UI.fsBody,
                    trailing: [
                      zedIconBtn(c, {
                        id: "hdr-rename-ok",
                        icon: "check",
                        tip: t("common.confirm"),
                        size: 22,
                        iconSize: 13,
                        onClick: (_e, c2) => this.commitRename(c2),
                      }),
                      zedIconBtn(c, {
                        id: "hdr-rename-cancel",
                        icon: "x",
                        tip: t("common.cancel"),
                        size: 22,
                        iconSize: 13,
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
                )
              )
              .when(!isRenamingCur, (el) => {
                return el.child(
                  zedInteractive(
                    h_flex()
                      .flex_initial()
                      .min_w(0)
                      .overflow_hidden()
                      .h(32)
                      .px(6)
                      .items_center()
                      .hover((sh) => sh.bg(c.hover))
                      .tooltip(tipWithKey(t("header.renameThread"), "keep-header.rename_thread"))
                      .child(
                        flexTruncateText(info.title, { size: UI.fsBody, weight: "semibold", color: c.fg, flex: false })
                      ),
                    {
                      id: "hdr-thread-title-btn",
                      role: "button",
                      label: info.title,
                      stopProp: true,
                      onDoubleClick: (_ev, c2) => this.startRename(tab.id, c2),
                    }
                  )
                );
              })
              .when(Boolean(info.branch) && !compactSm, (el) =>
                el.child(
                  zedPill(c, {
                    label: info.branch!,
                    icon: "git-branch",
                    tone: "neutral",
                    maxW: compactSm ? 96 : 156,
                  })
                )
              )
              // This thread's own PRs, open ones first; extra ones fold into a `+N` pill.
              .children(
                sortTrackedPrs(info.trackedPrs)
                  .slice(0, compactSm ? 1 : 2)
                  .map((pr: TrackedPr, i: number) => {
                    const vis = prVisual(c, pr);
                    const url = pr.url;
                    return zedPill(c, {
                      id: `hdr-pr-${i}`,
                      label: vis.label,
                      icon: vis.icon,
                      tone: vis.tone,
                      tooltip: pr.number
                        ? `${prRepoName(pr)} #${pr.number} · ${vis.state}\n${pr.title}`
                        : `${prRepoName(pr)} ${pr.branch} · ${vis.state}`,
                      onClick: url ? (_e, c2) => openExternalUrl(url, c2) : null,
                    });
                  })
              )
              .when((info.trackedPrs?.length || 0) > (compactSm ? 1 : 2), (el) =>
                el.child(
                  zedPill(c, {
                    id: "hdr-pr-more",
                    label: `+${info.trackedPrs.length - (compactSm ? 1 : 2)}`,
                    tooltip: trackedPrTooltip(c, sortTrackedPrs(info.trackedPrs).slice(compactSm ? 1 : 2)),
                  })
                )
              )
              .when(!info.trackedPrs?.length && Boolean(info.pr && !info.pr.none), (el) => {
                // Without a tracked list (a daemon that predates it) ownership is unknown: keep the full badge.
                const known = Array.isArray(info.trackedPrs);
                const vis = prVisual(c, info.pr);
                return el.child(
                  zedPill(c, {
                    id: "hdr-pr-branch",
                    label: `#${info.pr.number}`,
                    icon: known ? null : vis.icon,
                    tone: known ? "neutral" : vis.tone,
                    tooltip: known ? t("pr.notOwnedTip") : `PR #${info.pr.number}: ${info.pr.title || ""}`,
                    onClick: (_e, c2) => {
                      if (info.pr.url) openExternalUrl(info.pr.url, c2);
                    },
                  })
                );
              })
              .when(Boolean(info.badge), (el) => {
                const since = threadStateSince(info);
                const pill = {
                  id: "hdr-status-pill",
                  label: info.badge.label,
                  tone: badgeTone,
                  tooltip: since
                    ? t("header.statusSinceTip", { time: formatTimeClock(since, s.timestampFormat) })
                    : null,
                };
                return el.child(
                  info.badge.id === "working" || info.badge.id === "awaiting_children"
                    ? zedPill(c, { ...pill, icon: "spinner", spin: true })
                    : info.badge.id === "pending_approval" || info.badge.id === "awaiting_input"
                      ? zedPill(c, { ...pill, dot: true, pulseDot: true })
                      : zedPill(c, { ...pill, dot: Boolean(info.badge.dot) })
                );
              })
          )
          // Right: Handoff chip + Zero-shift 28x28 icon toolbar
          .child(
            h_flex()
              .flex_none()
              .gap(5)
              .items_center()
              .when(Boolean(info.canAwaitChildren || info.isAwaitingChildren), (el) =>
                el.child(
                  div()
                    .id("hdr-await-wrap")
                    .mr(4)
                    .child(
                      zedIconBtn(c, {
                        id: "hdr-await-children",
                        icon: "hourglass",
                        tip: info.isAwaitingChildren ? t("sidebar.stopAwaitChildren") : t("sidebar.awaitChildren"),
                        bg: c.raised,
                        color: c.working,
                        hoverBg: c.workingSurface,
                        active: Boolean(info.isAwaitingChildren),
                        activeBg: c.workingSurface,
                        activeColor: c.working,
                        activeUnderline: c.working,
                        onClick: () => awaitChildrenThread(tab.id, !info.isAwaitingChildren),
                      })
                    )
                )
              )
              .child(
                (() => {
                  const activeHo = getActiveHandoffForTab(tab.id, st);
                  const hostName = sp.machine || getLocalHostLabel() || formatLocalMachineScope() || "local";
                  if (activeHo && !["completed", "cancelled"].includes(activeHo.status)) {
                    const isFailed = activeHo.status === "failed";
                    const canCancel = !isFailed && activeHo.stageIdx < 3 && !activeHo.commitLocked;
                    const pct = Math.max(0, Math.min(100, Math.round(activeHo.stagePct || 0)));
                    const activeHandoffLabel = isFailed
                      ? t("toast.handoffFailed", { target: activeHo.targetMachine })
                      : activeHo.commitLocked || activeHo.stageIdx >= 3
                        ? t("handoff.stage3")
                        : `${t("header.handoffInProgress")} ${pct}%`;
                    return zedInteractive(
                      h_flex()
                        .flex_none()
                        .h(28)
                        .rounded(0)
                        .border_1()
                        .border_color(isFailed ? c.error : c.accent)
                        .bg(isFailed ? c.errorSurface : c.accentSurface)
                        .items_center()
                        .gap(6)
                        .px(8)
                        .tooltip(t("handoff.frozenBannerTitle", { target: activeHo.targetMachine }))
                        .child(
                          svg(I(isFailed ? "alert-circle" : "spinner"))
                            .w(12)
                            .h(12)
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
                            zedInteractive(
                              h_flex()
                                .w(18)
                                .h(18)
                                .items_center()
                                .justify_center()
                                .hover((sh) => sh.bg(c.hover))
                                .tooltip(t("handoff.cancelBtn"))
                                .child(svg(I("x")).w(11).h(11).text_color(c.accentText)),
                              {
                                id: "hdr-handoff-cancel",
                                role: "button",
                                label: t("handoff.cancelBtn"),
                                stopProp: true,
                                onClick: () => {
                                  void handoffCancel(activeHo.id);
                                },
                              }
                            )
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
                  const tip = tipWithKey(
                    t("header.handoffTooltip", { shortcut: "⇧M" }).replace(/\s*\([^)]*\)\s*$/, ""),
                    "keep-header.open_handoff"
                  );
                  return zedInteractive(
                    h_flex()
                      .flex_none()
                      .h(28)
                      .rounded(0)
                      .border_1()
                      .border_color(activePopupTrigger === "hdr-handoff-btn" ? c.accent : c.borderSubtle)
                      .bg(activePopupTrigger === "hdr-handoff-btn" ? c.selected : c.surface)
                      .items_center()
                      .hover((sh) => sh.bg(c.hover))
                      .tooltip(activePopupTrigger === "hdr-handoff-btn" ? "" : tip)
                      .child(
                        h_flex()
                          .px(7)
                          .h_full()
                          .items_center()
                          .gap(4)
                          .child(
                            svg(I(sp.machine ? "server" : "monitor"))
                              .w(12)
                              .h(12)
                              .flex_none()
                              .text_color(c.muted)
                          )
                          .when(!compactSm, (x) =>
                            x.child(
                              flexTruncateText(hostName, { size: UI.fsSub, color: c.muted, flex: false, maxW: 112 })
                            )
                          )
                      )
                      .child(div().h(14).border_l(1).border_color(c.borderSubtle))
                      .child(
                        h_flex()
                          .px(7)
                          .h_full()
                          .items_center()
                          .gap(4)
                          .child(svg(I("arrow-up-right")).w(12).h(12).flex_none().text_color(c.fg))
                          .when(!compactXs, (x) =>
                            x.child(
                              div().text_size(UI.fsSub).font_medium().text_color(c.fg).child(t("header.handoffLabel"))
                            )
                          )
                      ),
                    {
                      id: "hdr-handoff-btn",
                      role: "button",
                      label: t("header.handoffLabel"),
                      stopProp: true,
                      onMouseDownLeft: (ev) => {
                        this._handoffPress = capturePopupTriggerPress("hdr-handoff-btn", ev);
                      },
                      onClick: () => {
                        openHandoffPopup(this._handoffPress, { tabId: tab.id, title: info.title });
                        this._handoffPress = null;
                      },
                    }
                  );
                })()
              )
              .child(
                h_flex()
                  .id("hdr-state-track")
                  .flex_none()
                  .items_center()
                  .gap(3)
                  .px(3)
                  .py(2)
                  .rounded(0)
                  .bg(c.raised)
                  .when(Boolean(primaryBtn), (el) => el.child(div().mr(2).child(primaryBtn!)))
                  .child(
                    zedIconBtn(c, {
                      id: "hdr-pin",
                      icon: info.pinned ? "pin-off" : "pin",
                      tip: tipWithKey(
                        info.pinned ? t("sidebar.unpinThread") : t("sidebar.pinThread"),
                        "keep-header.toggle_pin"
                      ),
                      active: info.pinned,
                      activeColor: c.fg,
                      quiet,
                      onClick: () => (info.pinned ? unpinThread(tab.id) : pinThread(tab.id)),
                    })
                  )
                  .child(
                    zedIconBtn(c, {
                      id: "hdr-snooze",
                      icon: "alarm-clock",
                      tip:
                        activePopupTrigger === "hdr-snooze"
                          ? ""
                          : tipWithKey(
                              info.snoozedActive ? t("sidebar.wakeSnoozedThread") : t("sidebar.snoozeThread"),
                              "keep-header.open_snooze"
                            ),
                      active: info.snoozedActive,
                      activeColor: c.blocked,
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
                  .when(!primaryBtn || info.snoozedActive, (el) =>
                    el.child(
                      zedIconBtn(c, {
                        id: "hdr-settle",
                        icon: info.settled ? "rotate-ccw" : "circle-check",
                        tip: tipWithKey(
                          info.settled ? t("sidebar.unsettleThread") : t("sidebar.settleThread"),
                          "keep-header.toggle_settle"
                        ),
                        active: info.settled,
                        activeColor: c.done,
                        quiet,
                        onClick: () => requestSettleThread(tab.id, !info.settled, "manual"),
                      })
                    )
                  )
                  .when(Boolean(info.detachedFromTab), (el) =>
                    el.child(
                      zedIconBtn(c, {
                        id: "hdr-reattach",
                        icon: "corner-down-left",
                        tip: t("header.reattachChild"),
                        quiet,
                        onClick: () => reattachThread(tab.id),
                      })
                    )
                  )
              )
              .child(div().id("hdr-state-divider").flex_none().h(18).mx(5).border_l(1).border_color(c.border))
              .when(!compactXs, (el) =>
                el.child(
                  zedIconBtn(c, {
                    id: "hdr-split-term",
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
                  tip:
                    activePopupTrigger === "hdr-more"
                      ? ""
                      : compactXs
                        ? t("header.moreActionsTip")
                        : t("header.threadActions"),
                  quiet,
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
              .when(Boolean(w?.buttons), (el) => el.child(this.winControls(c, w)!))
          )
      );
    }, this._scope);
  }
}
