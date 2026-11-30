import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, panes, agents, focused, run, layout, terminals, settings as hostSettings, nextCommand, window as hostWindow, checking } from "herdr";
import {
  C,
  I,
  UI,
  renderAgentIcon,
  renderProjectIcon,
  getState,
  getSettings,
  getAllProjects,
  classifyThread,
  resolveEffectiveProject,
  findLayoutNode,
  isPanelOpen,
  toggleLeftSidebar,
  toggleRightPanel,
  pinThread,
  unpinThread,
  settleThread,
  unsettleThread,
  wakeThread,
  titlebarLeftPadding,
  buildShortcutMap,
  openExternalUrl,
  openNewThreadDialog,
  capturePopupTriggerPress,
  toggleAnchoredPopup,
  closeActivePopup,
  zedIconBtn,
  zedBtn,
  zedPill,
  t,
  createViewScope,
  flexTruncateText,
  loadSettingsFromDisk,
  refreshLocalHostLabel,
  setSyncTimerProviderFromCx,
  startDaemonSync,
  stopDaemonSync,
  checkPendingDaemonReconnect,
  flushDaemonRpcOutbox,
  syncToastTimer,
  syncHostChrome,
  reconcileDormantPanes,
  markTabSeen,
  getDaemonStatus,
  getDaemonPeers,
} from "./keep_core.js";

export default class KeepHeader extends View {
  close() {
    stopDaemonSync({ disconnect: true });
    this._scope?.close();
    this._scope = null;
  }

  init(_props, cx) {
    this._scope = createViewScope(this, cx);
    this._titlePress = null;
    this._snoozePress = null;
    this._morePress = null;
    this._lastSyncSig = "";
    this.headerBucket = "md";

    if (!checking()) {
      setSyncTimerProviderFromCx(cx);
      this._scope.spawn(async (c2, isClosed) => {
        await loadSettingsFromDisk();
        if (isClosed()) return;
        await refreshLocalHostLabel();
        if (isClosed()) return;
        startDaemonSync(c2);
        c2.notify();
      });
    }

    this._scope.spawn(async (cCmd, isClosed) => {
      while (!isClosed()) {
        const cmd = await nextCommand().catch(() => null);
        if (!cmd || isClosed()) break;
        if (cmd === "toggle_sidebar") {
          toggleLeftSidebar(cCmd);
          cCmd.notify();
        }
      }
    });
  }

  winControls(c, w) {
    if (!w?.buttons) return null;
    return h_flex()
      .flex_none()
      .gap(2)
      .items_center()
      .child(div().w(1).h(16).mx(4).bg(c.border))
      .child(
        div()
          .id("hdr-win-min")
          .w(30)
          .h(28)
          .rounded(4)
          .flex()
          .items_center()
          .justify_center()
          .cursor_pointer()
          .text_size(14)
          .text_color(c.muted)
          .hover((sh) => sh.bg(c.hover).text_color(c.fg))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click(() => run("window.minimize"))
          .child("−")
      )
      .child(
        div()
          .id("hdr-win-max")
          .w(30)
          .h(28)
          .rounded(4)
          .flex()
          .items_center()
          .justify_center()
          .cursor_pointer()
          .text_size(13)
          .text_color(c.muted)
          .hover((sh) => sh.bg(c.hover).text_color(c.fg))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click(() => run("window.maximize"))
          .child(w.maximized ? "❐" : "□")
      )
      .child(zedIconBtn(c, { id: "hdr-win-close", icon: "x", tip: t("header.closeWindow"), size: 28, iconSize: 14, onClick: () => run("window.close") }));
  }

  render(cx) {
    const c = C();
    const s = getSettings();
    const st = getState();
    const shortcut = buildShortcutMap();
    const tipWithKey = (label, action) => {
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

    if (!checking()) {
      checkPendingDaemonReconnect();
      flushDaemonRpcOutbox(cx);
      syncToastTimer(cx);
      const dStatus = getDaemonStatus();
      const dPeers = getDaemonPeers();
      const syncSig = [
        f?.tab || "",
        dStatus.status || "",
        dStatus.errorCode || "",
        dPeers.map((p) => `${p?.core_id || ""}:${p?.state || ""}:${p?.protocol_mismatch ? 1 : 0}`).join(","),
        allSpaces.map((x) => `${x.id}:${x.name}:${(x.tabs || []).map((tb) => `${tb.id}:${tb.settled ? 1 : 0}:${tb.active ? 1 : 0}`).join(",")}`).join(";"),
        allPanes.map((p) => `${p.pane}:${p.tab}:${p.terminal || ""}:${p.mod || ""}`).join(";"),
        allTerms.map((t) => `${t.address}:${t.state || ""}`).join(";"),
        Object.entries(st.threads || {}).map(([id, m]) => `${id}:${m.lastStatus || ""}:${m.settled ? 1 : 0}:${m.snoozedUntil || 0}:${m.wokeFromSnooze ? 1 : 0}:${m.unloaded ? 1 : 0}:${m.dormantPaneSynced ? 1 : 0}:${m.unread ? 1 : 0}`).join(";"),
      ].join("||");
      if (syncSig !== this._lastSyncSig) {
        this._lastSyncSig = syncSig;
        syncHostChrome(st, f, allSpaces);
        const curTabForSeen = f?.tab || allSpaces.flatMap((x) => x.tabs || []).find((tb) => tb.active)?.id || null;
        this._scope?.spawn(async (c2, isClosed) => {
          if (isClosed()) return;
          reconcileDormantPanes();
          if (curTabForSeen && getState().threads?.[curTabForSeen]?.unread) {
            markTabSeen(curTabForSeen);
          }
          c2?.notify?.();
        });
      }
    }

    const sp = allSpaces.find((x) => x.id === f?.space) || allSpaces.find((x) => x.active) || null;
    const tab = sp?.tabs?.find((t) => t.id === f?.tab) || sp?.tabs?.find((t) => t.active) || null;

    const lTree = layout();
    const sideHidden = Boolean(findLayoutNode(lTree?.root || lTree, "sidebar")?.hidden);
    const panelOpen = isPanelOpen("panel");
    const panelTab = findLayoutNode(lTree?.root || lTree, "panel-body")?.active || st.ui.rightPanelTab || "diff";
    const padL = sideHidden ? titlebarLeftPadding() : 12;
    const onHdrSize = (sz, c2) => {
      if (!sz || sz.width <= 0) return;
      const zoom = Number(hostSettings?.()?.zoom) || 1;
      const wLog = sz.width / zoom;
      const nextB = wLog < 540 ? "xs" : wLog < 680 ? "sm" : "md";
      if (nextB !== this.headerBucket) {
        this.headerBucket = nextB;
        c2?.notify?.();
      }
    };
    const compactXs = this.headerBucket === "xs";
    const compactSm = this.headerBucket === "sm" || compactXs;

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
        .when(Boolean(w?.buttons), (el) => el.child(this.winControls(c, w)));
    }

    const tabPanes = allPanes.filter((p) => p.tab === tab.id);
    const info = classifyThread(tab, sp, st.threads[tab.id], s, st, tabPanes, termMap, Date.now(), agentMap, c);
    const baseProj = resolveEffectiveProject(sp, info.gitInfo, s.sidebarProjectGroupingMode);
    const proj = getAllProjects(st, allSpaces, s).find((p) => p.key === baseProj.key) || baseProj;

    let badgeTone = "neutral";
    if (info.badge?.id === "pending_approval") badgeTone = "blocked";
    else if (info.badge?.id === "awaiting_input") badgeTone = "indigo";
    else if (info.badge?.id === "working") badgeTone = "working";
    else if (info.badge?.id === "failed") badgeTone = "error";
    else if (info.badge?.id === "plan_ready") badgeTone = "violet";
    else if (info.badge?.id === "completed") badgeTone = "done";

    let primaryBtn = null;
    if (s.uxGroupAttention && !compactXs) {
      const btnMinW = compactSm ? null : 92;
      if (info.snoozedActive) {
        primaryBtn = zedBtn(c, { id: "hdr-primary-act", label: t("common.wakeNow"), icon: "bell", variant: "warn", minW: btnMinW, onClick: () => wakeThread(tab.id) });
      } else if (info.settled) {
        primaryBtn = zedBtn(c, { id: "hdr-primary-act", label: t("common.unsettle"), icon: "rotate-ccw", variant: "primary", minW: btnMinW, onClick: () => unsettleThread(tab.id) });
      } else {
        primaryBtn = zedBtn(c, { id: "hdr-primary-act", label: t("common.settle"), icon: "circle-check", variant: "default", minW: btnMinW, onClick: () => settleThread(tab.id, "manual") });
      }
    }

    return h_flex()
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
          .when(Boolean(sp.machine), (el) => el.child(zedPill(c, { label: sp.machine, icon: "server", tone: "accent" })))
          .child(
            h_flex()
              .id("hdr-project-crumb")
              .flex_none()
              .min_w(0)
              .h(32)
              .gap(7)
              .items_center()
              .px(8)
              .cursor_pointer()
              .hover((sh) => sh.bg(c.hover))
              .tooltip(proj.isScratch ? t("header.newThreadScratchTip") : t("header.newThreadInTip", { name: proj.name || sp.name || t("common.project") }))
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click(() =>
                openNewThreadDialog(
                  proj.isScratch
                    ? { isScratch: true, machine: sp.machine ?? null }
                    : { projectKey: proj.key, projectSpaceId: sp.id, folder: sp.folder, machine: sp.machine ?? null }
                )
              )
              .child(renderProjectIcon(proj.name, { isScratch: Boolean(proj.isScratch), size: 17, c, color: proj.color, faviconPath: proj.faviconPath }))
              .when(!compactXs, (el) => el.child(renderAgentIcon(info.agent, 17, { c })))
              .child(
                flexTruncateText(proj.isScratch ? t("common.noProject") : (proj.name || sp.name || t("common.project")), {
                  size: UI.fsBody,
                  color: c.muted,
                  flex: false,
                  maxW: compactXs ? 104 : compactSm ? 132 : 180,
                })
              )
          )
          .child(div().text_size(UI.fsBody).text_color(c.dim).child("/"))
          .child(
            h_flex()
              .id("hdr-thread-title-btn")
              .h(32)
              .gap(6)
              .items_center()
              .min_w(0)
              .overflow_hidden()
              .px(8)
              .cursor_pointer()
              .hover((sh) => sh.bg(c.hover))
              .on_mouse_down("left", (ev, cx) => {
                cx.stop_propagation();
                this._titlePress = capturePopupTriggerPress("hdr-title", ev);
              })
              .on_click((ev) => {
                if (ev.click_count >= 2) {
                  closeActivePopup("action");
                  run("tab.rename", { id: tab.id });
                } else {
                  toggleAnchoredPopup({
                    triggerId: "hdr-title",
                    pressState: this._titlePress,
                    mod: "keep-context-menu",
                    width: UI.popupMenuW,
                    align: "left",
                    props: { tabId: tab.id, spaceId: sp.id },
                  });
                  this._titlePress = null;
                }
              })
              .child(flexTruncateText(info.title, { size: UI.fsBody, weight: "semibold", color: c.fg, flex: false }))
              .child(svg(I("chevron-down")).w(13).h(13).flex_none().text_color(c.dim))
          )
          .when(Boolean(info.branch) && !compactXs, (el) =>
            el.child(
              h_flex()
                .flex_none()
                .h(22)
                .px(7)
                .bg(c.raised)
                .items_center()
                .gap(5)
                .child(svg(I("git-branch")).w(13).h(13).text_color(c.dim))
                .child(flexTruncateText(info.branch, { size: UI.fsSub, color: c.muted, flex: false, maxW: compactSm ? 96 : 156 }))
            )
          )
          .when(Boolean(info.pr && !info.pr.none), (el) =>
            el.child(
              zedPill(c, {
                id: "hdr-pr-badge",
                label: `#${info.pr.number}`,
                icon: info.pr.state === "MERGED" ? "git-merge" : "git-pull-request",
                tone: info.pr.state === "MERGED" ? "violet" : info.pr.state === "CLOSED" ? "error" : "done",
                tooltip: `PR #${info.pr.number}: ${info.pr.title}`,
                onClick: (_e, c2) => {
                  if (info.pr.url) openExternalUrl(info.pr.url, c2);
                },
              })
            )
          )
          .when(Boolean(info.badge), (el) =>
            el.child(
              info.badge.id === "working"
                ? zedPill(c, { label: info.badge.label, tone: badgeTone, icon: "spinner", spin: true })
                : info.badge.id === "pending_approval" || info.badge.id === "awaiting_input"
                  ? zedPill(c, { label: info.badge.label, tone: badgeTone, dot: true, pulseDot: true })
                  : zedPill(c, { label: info.badge.label, tone: badgeTone, dot: Boolean(info.badge.dot) })
            )
          )
      )
      // Right: Zero-shift 28x28 icon toolbar
      .child(
        h_flex()
          .flex_none()
          .gap(3)
          .items_center()
          .child(
            h_flex()
              .id("hdr-state-track")
              .flex_none()
              .items_center()
              .gap(3)
              .px(3)
              .py(2)
              .rounded(6)
              .bg(c.raised)
              .border_1()
              .border_color(c.border)
              .when(Boolean(primaryBtn), (el) => el.child(div().mr(2).child(primaryBtn)))
              .child(
                zedIconBtn(c, {
                  id: "hdr-pin",
                  icon: info.pinned ? "pin-off" : "pin",
                  tip: tipWithKey(info.pinned ? t("sidebar.unpinThread") : t("sidebar.pinThread"), "keep-sidebar.toggle_pin"),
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
                  tip: tipWithKey(info.snoozedActive ? t("sidebar.wakeSnoozedThread") : t("sidebar.snoozeThread"), "keep-sidebar.open_snooze"),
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
                    tip: tipWithKey(info.settled ? t("sidebar.unsettleThread") : t("sidebar.settleThread"), "keep-sidebar.toggle_settle"),
                    active: info.settled,
                    activeColor: c.done,
                    quiet,
                    onClick: () => (info.settled ? unsettleThread(tab.id) : settleThread(tab.id, "manual")),
                  })
                )
              )
          )
          .child(div().id("hdr-state-divider").flex_none().w(1).h(18).mx(5).bg(c.border))
          .child(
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
          .child(
            zedIconBtn(c, {
              id: "hdr-diff",
              icon: "file-diff",
              tip: tipWithKey(t("header.toggleChanges"), "keep-sidebar.toggle_panel"),
              active: panelOpen && panelTab === "diff",
              quiet,
              onClick: (_e, cx) => toggleRightPanel("diff", cx),
            })
          )
          .child(zedIconBtn(c, { id: "hdr-files", icon: "files", tip: t("header.toggleFiles"), active: panelOpen && panelTab === "files", quiet, onClick: (_e, cx) => toggleRightPanel("files", cx) }))
          .child(zedIconBtn(c, { id: "hdr-details", icon: "info", tip: t("header.toggleDetails"), active: panelOpen && panelTab === "details", quiet, onClick: (_e, cx) => toggleRightPanel("details", cx) }))
          .child(
            zedIconBtn(c, {
              id: "hdr-more",
              icon: "more-horizontal",
              tip: t("header.threadActions"),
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
          .when(Boolean(w?.buttons), (el) => el.child(this.winControls(c, w)))
      );
  }
}
