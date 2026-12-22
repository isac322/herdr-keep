import { View, div, svg, type AsyncContext, type Color, type Context, type Element } from "gpui-kit";
import { h_flex } from "gpui-base";
import { focused, spaces, panes, terminals, agents, openOverlay } from "herdr";
import type { ActivePopupState, ViewScope } from "../../src/keep_types.ts";
import {
  ACTION_ICON,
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
  formatHostLabel,
  getLocalHostLabel,
  localHostTooltip,
  middleTruncate,
  getActiveHandoffForTab,
  buildShortcutMap,
  capturePopupTriggerPress,
  HANDOFF_TRIGGER_ID,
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
  formatTimeClock,
  formatRelativeAge,
  getHeaderSubtabsMode,
  HEADER_BOUNDS_KEY,
  hostZoom,
  frameShared as shared,
  zedInteractive,
  machineIcon,
  isSidebarHidden,
  toastMessage,
  renderToastStrip,
  zedIconBtn,
  zedBtn,
  zedPill,
  flexTruncateText,
  type TrackedPr,
} from "../../src/keep_core.ts";

/** Space between the machine, the branch and the pull requests. */
const GROUP_GAP = 16;
/** The machine button's own side padding. */
const MACHINE_PAD = 5;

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

      // With the sidebar hidden its undo strip has no place, so this bar shows it.
      const toastEl =
        isSidebarHidden() && toastMessage() !== null
          ? h_flex()
              .id("sb-toast")
              .flex_none()
              .h_full()
              .max_w(420)
              .pl(UI.inset)
              .bg(c.popover)
              .child(renderToastStrip(c, UI.statusH))
          : null;
      const homeOpen = isProjectHomeOpen(st);
      const emptyBar = () => {
        setQaScopeMeta(this._scope, { visible: toastEl !== null });
        const bar = h_flex().id("keep-statusbar-root").size_full().justify_end();
        // Project home has nothing to say here, so its page runs on to the window's edge.
        if (homeOpen && !toastEl) return bar.bg(c.canvas);
        return bar
          .bg(c.chrome)
          .border_t_1()
          .border_color(c.border)
          .when(toastEl !== null, (el) => el.child(toastEl!));
      };

      if (homeOpen) return emptyBar();

      const { space: sp, tab } = resolveFocusedTab(f, allSpaces);
      if (!sp || !tab) return emptyBar();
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

      const hostName = formatHostLabel(sp.machine);
      const hostTip = localHostTooltip(sp.machine);
      const activePopup = shared("keep.activePopup") as ActivePopupState | null;
      const switchOpen = Boolean(activePopup?.open && activePopup.triggerId === HANDOFF_TRIGGER_ID);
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
          const fromHost = hbObj?.fromMachine || sp.machine || getLocalHostLabel();
          nText =
            bannerModel.kind === "handoff_info"
              ? t("banner.handoffInfoTitle", { from: fromHost })
              : t("banner.handoffDoneTitle", { from: fromHost });
          onDismiss = () => {
            void handoffDismissBanner(tab.id);
          };
        } else if (bannerModel.kind === "snoozed") {
          nFg = c.blocked;
          nIcon = ACTION_ICON.snooze;
          const untilMs = typeof bmSess?.snoozedUntil === "number" ? bmSess.snoozedUntil : null;
          nText = untilMs
            ? t("banner.snoozed", {
                left: formatTimeLeft(untilMs - Date.now()),
                until: formatTimeClock(untilMs, s.timestampFormat),
              })
            : t("shelf.titleSnoozed");
          actionBtn = zedBtn(c, {
            id: "sb-notice-wake",
            label: t("common.wakeNow"),
            variant: "warn",
            size: "xs",
            onClick: () => wakeThread(tab.id),
          });
        } else if (bannerModel.kind === "settled") {
          nFg = c.muted;
          nIcon = ACTION_ICON.settle;
          const age =
            typeof bmSess?.settledAt === "number"
              ? formatRelativeAge(bmSess.settledAt, s.timestampFormat, Date.now())
              : "";
          let suffix = "";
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
            kbd: buildShortcutMap()("keep-header.toggle_settle") || null,
            size: "xs",
            onClick: () => unsettleThread(tab.id),
          });
        }

        if (nText) {
          noticeEl = h_flex()
            .id("sb-notice")
            .h(UI.btnSmH)
            // Beside a button the text has no fill, so only the button looks like one.
            .pl(actionBtn ? 0 : 7)
            .pr(actionBtn ? 0 : onDismiss ? 3 : 7)
            .gap(5)
            .items_center()
            .bg(actionBtn ? "#00000000" : nBg)
            .rounded(0)
            .child(svg(I(nIcon)).size(UI.iconXs).flex_none().text_color(nFg))
            .child(
              flexTruncateText(nText, {
                size: UI.fsMeta,
                weight: "medium",
                color: nFg,
                flex: false,
                maxW: 260,
              })
            )
            .when(Boolean(actionBtn), (el) => el.child(div().flex_none().ml(5).child(actionBtn!)))
            .when(Boolean(onDismiss), (el) =>
              el.child(
                zedIconBtn(c, {
                  id: "sb-notice-dismiss",
                  icon: "x",
                  tip: t("statusbar.dismissNotice"),
                  size: "xs",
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
        ? zedPill(c, {
            id: "sb-overlay-toggle",
            size: "xs",
            tone: "working",
            dot: true,
            label: [
              subChildren.length > 0 ? t("statusbar.subCount", { n: subChildren.length }) : "",
              fileStage.files.length > 0 ? t("statusbar.fileCount", { n: fileStage.files.length }) : "",
            ]
              .filter(Boolean)
              .join(" · "),
            tooltip: t("statusbar.showTabsOverlay"),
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
          })
        : null;

      // A pull request is a reference, not a state of the thread: only its icon is colored.
      const prPill = (id: string, pr: Partial<TrackedPr>, tooltip: string) => {
        const vis = prVisual(c, pr);
        const url = pr.url;
        return zedPill(c, {
          id,
          size: "xs",
          label: vis.label,
          icon: vis.icon,
          iconColor: vis.color,
          tooltip,
          onClick: url ? (_e, c2) => openExternalUrl(url, c2) : null,
        });
      };
      const prPills = trackedPrs
        .slice(0, 2)
        .map((pr: TrackedPr, i: number) =>
          prPill(
            `sb-pr-${i}`,
            pr,
            pr.number
              ? `${prRepoName(pr)} #${pr.number} · ${prVisual(c, pr).state}\n${pr.title}`
              : `${prRepoName(pr)} ${pr.branch} · ${prVisual(c, pr).state}`
          )
        );
      if (trackedPrs.length > 2) {
        prPills.push(
          zedPill(c, {
            id: "sb-pr-more",
            size: "xs",
            label: `+${trackedPrs.length - 2}`,
            tooltip: trackedPrTooltip(c, trackedPrs.slice(2)),
          })
        );
      }
      if (!trackedPrs.length && info.pr && !info.pr.none) {
        prPills.push(prPill("sb-pr-branch", info.pr, `PR #${info.pr.number}: ${info.pr.title || ""}`));
      }
      // With nothing on the right the branch may take most of the bar; its end tells branches apart.
      const branchMaxW = noticeEl || overlayChip || toastEl ? 160 : 420;

      return (
        h_flex()
          .id("keep-statusbar-root")
          .size_full()
          // The machine button's own padding completes the inset.
          .pl(UI.inset - MACHINE_PAD)
          // The toast's close button is flush with the edge.
          .pr(toastEl ? 0 : UI.inset)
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
              .overflow_hidden()
              .child(
                zedInteractive(
                  h_flex()
                    .h(UI.btnSmH)
                    .px(MACHINE_PAD)
                    .gap(5)
                    .flex_none()
                    .items_center()
                    .text_color(c.muted)
                    .bg(switchOpen ? c.hover : "#00000000")
                    .hover((sh) => sh.bg(c.hover))
                    .when(!switchOpen, (el) =>
                      el.tooltip(t("statusbar.switchMachineTip", { host: hostTip || hostName }))
                    )
                    .child(
                      svg(I(machineIcon(sp.machine)))
                        .size(UI.iconXs)
                        .flex_none()
                        .text_color(c.muted)
                    )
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
                      el
                        .child(div().text_size(UI.fsMeta).line_height(UI.metaLine).child(t("statusbar.switchMachine")))
                        .child(
                          svg(I(switchOpen ? "chevron-up" : "chevron-down"))
                            .size(UI.iconXs)
                            .flex_none()
                            .text_color(c.dim)
                        )
                    ),
                  {
                    id: "sb-machine-btn",
                    role: "button",
                    label: hostName,
                    onMouseDownLeft: (ev) => {
                      this._handoffPress = capturePopupTriggerPress(HANDOFF_TRIGGER_ID, ev);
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
                el.child(
                  h_flex()
                    .id("sb-branch")
                    .ml(GROUP_GAP - MACHINE_PAD)
                    .flex_initial()
                    .min_w(0)
                    .overflow_hidden()
                    .gap(4)
                    .items_center()
                    .child(svg(I("git-branch")).size(UI.iconXs).flex_none().text_color(c.muted))
                    .child(
                      flexTruncateText(middleTruncate(info.branch!, Math.floor(branchMaxW / (UI.fsMeta * 0.55))), {
                        size: UI.fsMeta,
                        color: c.muted,
                        flex: false,
                        maxW: branchMaxW,
                      })
                    )
                    .tooltip(info.branch!)
                )
              )
              .when(prPills.length > 0, (el) =>
                el.child(
                  h_flex()
                    .flex_none()
                    .gap(6)
                    .items_center()
                    .ml(info.branch ? GROUP_GAP : GROUP_GAP - MACHINE_PAD)
                    .children(prPills)
                )
              )
          )
          .child(
            h_flex()
              .id("sb-right")
              .flex_none()
              .h_full()
              .items_center()
              .gap(8)
              .when(Boolean(overlayChip), (el) => el.child(overlayChip!))
              // A toast is gone in seconds and holds the only Undo, so it stands in for the notice.
              .when(Boolean(noticeEl) && !toastEl, (el) => el.child(noticeEl!))
              .when(toastEl !== null, (el) => el.child(toastEl!))
          )
      );
    }, this._scope);
  }
}
