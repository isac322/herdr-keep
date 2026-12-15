import { View, div, svg, type AsyncContext, type Color, type Context, type Element } from "gpui-kit";
import { h_flex } from "gpui-base";
import { openOverlay } from "herdr";
import type { ViewScope } from "../../src/keep_types.ts";
import {
  frameFocused as focused,
  frameSpaces as spaces,
  framePanes as panes,
  frameTerminals as terminals,
  frameAgents as agents,
  C,
  I,
  UI,
  t,
  createViewScope,
  withFrameSnapshot,
  setQaScopeMeta,
  getState,
  getSettings,
  lookupSessionView,
  resolveSessionView,
  resolveFocusedTab,
  resolveSubtabChildren,
  getThreadFileStage,
  resolveBannerViewModel,
  isBlockingBannerKind,
  isProjectHomeOpen,
  formatLocalMachineScope,
  getLocalHostLabel,
  getActiveHandoffForTab,
  capturePopupTriggerPress,
  openHandoffPopup,
  openExternalUrl,
  sortTrackedPrs,
  prVisual,
  trackedPrTooltip,
  prRepoName,
  wakeThread,
  unsettleThread,
  dismissWoke,
  handoffDismissBanner,
  formatTimeLeft,
  formatRelativeAge,
  getHeaderSubtabsMode,
  HEADER_BOUNDS_KEY,
  hostZoom,
  frameShared as shared,
  zedInteractive,
  zedIconBtn,
  zedBtn,
  zedPill,
  flexTruncateText,
  type TrackedPr,
} from "../../src/keep_core.ts";

export default class KeepStatusbar extends View {
  _scope!: ViewScope | null;
  _handoffPress!: ReturnType<typeof capturePopupTriggerPress> | null;

  init(_props: Record<string, any> | undefined, cx: AsyncContext): void {
    this._scope = createViewScope(this, cx, { modName: "keep-statusbar", slot: "statusbar" });
    this._handoffPress = null;
  }

  close(): void {
    this._handoffPress = null;
    this._scope?.close();
    this._scope = null;
  }

  render(_cx: Context): Element {
    return withFrameSnapshot(() => {
      const c = C();
      const s = getSettings();
      const st = getState();
      const f = focused();
      const allSpaces = spaces();
      const allPanes = panes();

      if (isProjectHomeOpen(st)) {
        setQaScopeMeta(this._scope, { visible: false });
        return h_flex().id("keep-statusbar-root").size_full().bg(c.chrome).border_t_1().border_color(c.border);
      }

      const { space: sp, tab } = resolveFocusedTab(f, allSpaces);
      if (!sp || !tab) {
        setQaScopeMeta(this._scope, { visible: false });
        return h_flex().id("keep-statusbar-root").size_full().bg(c.chrome).border_t_1().border_color(c.border);
      }
      setQaScopeMeta(this._scope, { visible: true });

      const termMap = new Map((terminals() || []).map((tm) => [tm.address, tm]));
      const agentMap = new Map((agents() || []).map((ag) => [ag.address, ag]));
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

      const hostName = sp.machine || getLocalHostLabel() || formatLocalMachineScope() || "local";
      const activeHo = getActiveHandoffForTab(tab.id, st);
      const trackedPrs = sortTrackedPrs(info.trackedPrs);

      // Non-blocking notices (woke, handoff_complete, live snoozed, live settled) live on the right side
      // of the status bar with a clean × icon button instead of a verbose "Dismiss" text button.
      const bannerModel = resolveBannerViewModel(st, f, allSpaces, allPanes);
      const showNotice = Boolean(bannerModel.visible && !isBlockingBannerKind(bannerModel.kind));
      let noticeEl: Element | null = null;
      if (showNotice) {
        let nBg: Color = c.raised;
        let nFg: Color = c.fg;
        let nIcon = "bell";
        let nText = "";
        let onDismiss: (() => void) | null = null;
        let actionBtn: Element | null = null;

        const bmSess = lookupSessionView(st.sessions, tab.id) as Record<string, unknown> | null | undefined;
        if (bannerModel.kind === "woke") {
          nBg = c.blockedSurface;
          nFg = c.blocked;
          nIcon = "bell";
          nText = t("banner.woke");
          onDismiss = () => dismissWoke(tab.id);
        } else if (bannerModel.kind === "handoff_done" || bannerModel.kind === "handoff_info") {
          nBg = bannerModel.kind === "handoff_info" ? c.accentSurface : c.doneSurface;
          nFg = bannerModel.kind === "handoff_info" ? c.accentText : c.done;
          nIcon = bannerModel.kind === "handoff_info" ? "info" : "circle-check";
          const hbObj = bmSess?.handoffBanner as { fromMachine?: string } | null | undefined;
          const fromHost = hbObj?.fromMachine || hostName;
          nText =
            bannerModel.kind === "handoff_info"
              ? t("banner.handoffInfoTitle", { from: fromHost })
              : t("banner.handoffDoneTitle", { from: fromHost });
          onDismiss = () => {
            void handoffDismissBanner(tab.id);
          };
        } else if (bannerModel.kind === "snoozed") {
          nBg = c.blockedSurface;
          nFg = c.blocked;
          nIcon = "clock";
          const untilMs = typeof bmSess?.snoozedUntil === "number" ? bmSess.snoozedUntil : null;
          const rem = untilMs ? formatTimeLeft(untilMs - Date.now()) : "";
          nText = rem ? `${t("banner.snoozedUntil")} ${rem}` : t("banner.snoozed");
          actionBtn = zedBtn(c, {
            id: "sb-notice-wake",
            label: t("common.wakeNow"),
            variant: "warn",
            size: "xs",
            onClick: () => wakeThread(tab.id),
          });
        } else if (bannerModel.kind === "settled") {
          nBg = c.raised;
          nFg = c.muted;
          nIcon = "circle-check";
          const age =
            typeof bmSess?.settledAt === "number"
              ? formatRelativeAge(bmSess.settledAt, s.timestampFormat, Date.now())
              : "";
          let suffix = t("banner.settledSuffixIdle");
          if (bmSess?.residency === "unloaded") {
            suffix = t("banner.settledSuffixUnloaded");
          } else {
            const effAct = bmSess?.effectiveActivity;
            if (effAct === "working" || bmSess?.isWorkingEffective) suffix = t("banner.settledSuffixWorking");
            else if (effAct === "pending_approval") suffix = t("banner.settledSuffixApproval");
            else if (effAct === "awaiting_input") suffix = t("banner.settledSuffixInput");
          }
          nText = t("banner.settled", { age, suffix }).trim();
          actionBtn = zedBtn(c, {
            id: "sb-notice-unsettle",
            label: t("common.unsettle"),
            variant: "default",
            size: "xs",
            onClick: () => unsettleThread(tab.id),
          });
        }

        if (nText) {
          noticeEl = h_flex()
            .id("sb-notice")
            .h(20)
            .pl(7)
            .pr(onDismiss ? 2 : 7)
            .gap(5)
            .items_center()
            .bg(nBg)
            .rounded(0)
            .child(svg(I(nIcon)).w(11).h(11).flex_none().text_color(nFg))
            .child(
              flexTruncateText(nText, {
                size: UI.fsMeta,
                weight: "medium",
                color: nFg,
                flex: false,
                maxW: 260,
              })
            )
            .when(Boolean(actionBtn), (el) => el.child(actionBtn!))
            .when(Boolean(onDismiss), (el) =>
              el.child(
                zedIconBtn(c, {
                  id: "sb-notice-dismiss",
                  icon: "x",
                  tip: t("statusbar.dismissNotice"),
                  size: 16,
                  iconSize: 10,
                  color: nFg,
                  hoverBg: c.hover,
                  onClick: () => onDismiss!(),
                })
              )
            );
        }
      }

      // Overlay quick-toggle pill when subtabs are in overlay mode
      const subChildren = resolveSubtabChildren(tab.id, st);
      const fileStage = getThreadFileStage(tab.id);
      const extraCount = subChildren.length + fileStage.files.length;
      const inOverlayMode = getHeaderSubtabsMode() === "overlay" && extraCount > 0;
      const overlayChip = inOverlayMode
        ? zedInteractive(
            h_flex()
              .h(20)
              .px(6)
              .gap(4)
              .items_center()
              .bg(c.workingSurface)
              .hover((sh) => sh.bg(c.hover))
              .tooltip(t("statusbar.showTabsOverlay"))
              .child(div().w(6).h(6).rounded_full().bg(c.working))
              .child(
                div()
                  .text_size(UI.fsMeta)
                  .font_medium()
                  .text_color(c.working)
                  .child(
                    subChildren.length > 0 && fileStage.files.length > 0
                      ? `${subChildren.length} sub · ${fileStage.files.length} file`
                      : subChildren.length > 0
                        ? `${subChildren.length} sub`
                        : `${fileStage.files.length} file`
                  )
              ),
            {
              id: "sb-overlay-toggle",
              role: "button",
              label: t("statusbar.showTabsOverlay"),
              onClick: () => {
                const hb = shared(HEADER_BOUNDS_KEY) as { x?: number; y?: number; width?: number } | null;
                const z = hostZoom();
                openOverlay({
                  mod: "keep-subtabs",
                  kind: "popup",
                  frame: "none",
                  width: Math.max(320, Math.round(hb?.width ?? 960)),
                  height: 36,
                  at: {
                    x: Math.round((hb?.x ?? 312) * z),
                    y: Math.round((hb?.y ?? 46) * z),
                  },
                });
              },
            }
          )
        : null;

      return h_flex()
        .id("keep-statusbar-root")
        .size_full()
        .px(10)
        .bg(c.chrome)
        .border_t_1()
        .border_color(c.border)
        .items_center()
        .justify_between()
        .gap(10)
        .overflow_hidden()
        .child(
          h_flex()
            .id("sb-left")
            .flex_1()
            .min_w(0)
            .items_center()
            .gap(8)
            .overflow_hidden()
            .child(
              zedInteractive(
                h_flex()
                  .h(20)
                  .px(5)
                  .gap(5)
                  .items_center()
                  .hover((sh) => sh.bg(c.hover))
                  .tooltip(t("header.switchMachineTip"))
                  .child(svg(I("server")).w(11).h(11).flex_none().text_color(c.muted))
                  .child(
                    flexTruncateText(hostName, {
                      size: UI.fsMeta,
                      weight: "medium",
                      color: c.fg,
                      flex: false,
                      maxW: 140,
                    })
                  )
                  .when(!activeHo, (el) =>
                    el.child(
                      div()
                        .text_size(UI.fsMeta)
                        .text_color(c.accentText)
                        .child(`↗ ${t("statusbar.switchMachine")}`)
                    )
                  ),
                {
                  id: "sb-machine-btn",
                  role: "button",
                  label: hostName,
                  onMouseDownLeft: (ev) => {
                    this._handoffPress = capturePopupTriggerPress("sb-machine-btn", ev);
                  },
                  onClick: () => {
                    const press = this._handoffPress || { bounds: null, suppressOpen: false };
                    this._handoffPress = null;
                    if (press.suppressOpen) return;
                    openHandoffPopup(press, { tabId: tab.id, title: info.title });
                  },
                }
              )
            )
            .when(Boolean(info.branch), (el) =>
              el.child(div().text_size(UI.fsMeta).text_color(c.borderStrong).child("·")).child(
                h_flex()
                  .id("sb-branch")
                  .gap(4)
                  .items_center()
                  .child(svg(I("git-branch")).w(11).h(11).flex_none().text_color(c.muted))
                  .child(
                    flexTruncateText(info.branch!, {
                      size: UI.fsMeta,
                      color: c.muted,
                      flex: false,
                      maxW: 160,
                    })
                  )
              )
            )
            .when(trackedPrs.length > 0, (el) =>
              el.child(div().text_size(UI.fsMeta).text_color(c.borderStrong).child("·")).children(
                trackedPrs.slice(0, 2).map((pr: TrackedPr, i: number) => {
                  const vis = prVisual(c, pr);
                  const url = pr.url;
                  return zedPill(c, {
                    id: `sb-pr-${i}`,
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
            )
            .when(trackedPrs.length > 2, (el) =>
              el.child(
                zedPill(c, {
                  id: "sb-pr-more",
                  label: `+${trackedPrs.length - 2}`,
                  tooltip: trackedPrTooltip(c, trackedPrs.slice(2)),
                })
              )
            )
            .when(!trackedPrs.length && Boolean(info.pr && !info.pr.none), (el) => {
              const vis = prVisual(c, info.pr);
              return el.child(div().text_size(UI.fsMeta).text_color(c.borderStrong).child("·")).child(
                zedPill(c, {
                  id: "sb-pr-branch",
                  label: `#${info.pr.number}`,
                  icon: vis.icon,
                  tone: vis.tone,
                  tooltip: `PR #${info.pr.number}: ${info.pr.title || ""}`,
                  onClick: (_e, c2) => {
                    if (info.pr.url) openExternalUrl(info.pr.url, c2);
                  },
                })
              );
            })
        )
        .child(
          h_flex()
            .id("sb-right")
            .flex_none()
            .items_center()
            .gap(8)
            .when(Boolean(overlayChip), (el) => el.child(overlayChip!))
            .when(Boolean(noticeEl), (el) => el.child(noticeEl!))
        );
    }, this._scope);
  }
}
