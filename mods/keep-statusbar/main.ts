import { View, div, svg, type AsyncContext, type Color, type Context, type Element } from "gpui-kit";
import { h_flex } from "gpui-base";
import { focused, spaces, panes, terminals, agents, openOverlay } from "herdr";
import type { ActivePopupState, KeepState, ThemePalette, ViewScope } from "../../src/keep_types.ts";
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
  openPrsDialog,
  findUnifiedProjectByKey,
  canonicalComparePath,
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
  formatSinceAge,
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

/** The side padding of each item on the left, where a button shows its hover fill. */
const ITEM_PAD = 5;
/** Between two of them, which leaves 16px from text to text. */
const ITEM_GAP = 16 - 2 * ITEM_PAD;

/** One reference on the left: only its icon may have a color, and a fill shows on hover alone. */
function barItem(
  c: ThemePalette,
  opts: {
    id: string;
    label: string;
    icon?: string;
    iconColor?: Color;
    textColor?: Color;
    tooltip?: string;
    onClick?: ((cx: Context) => void) | null;
  }
): Element {
  let el = h_flex().h(UI.btnSmH).px(ITEM_PAD).gap(4).flex_none().items_center();
  if (opts.tooltip) el = el.tooltip(opts.tooltip);
  if (opts.icon)
    el = el.child(
      svg(I(opts.icon))
        .size(UI.iconXs)
        .flex_none()
        .text_color(opts.iconColor ?? c.muted)
    );
  el = el.child(
    flexTruncateText(opts.label, { size: UI.fsMeta, color: opts.textColor ?? c.muted, flex: false, maxW: 200 })
  );
  const { onClick } = opts;
  if (!onClick) return el.id(opts.id);
  return zedInteractive(
    el.hover((sh) => sh.bg(c.hover)),
    { id: opts.id, role: "button", label: opts.label, onClick: (_e, cx) => onClick(cx) }
  );
}

export default class KeepStatusbar extends View {
  _scope!: ViewScope | null;
  _handoffPress!: ReturnType<typeof capturePopupTriggerPress> | null;

  init(_props: Record<string, any> | undefined, cx: AsyncContext): void {
    this._scope = createViewScope(this, cx, { modName: "keep-statusbar", slot: "statusbar" });
    this._handoffPress = null;
  }

  close(): void | Promise<void> {
    this._handoffPress = null;
    const closing = this._scope?.close();
    this._scope = null;
    return closing;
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
      const bar = () =>
        h_flex()
          .id("keep-statusbar-root")
          .size_full()
          // The first item's own padding completes the inset.
          .pl(UI.inset - ITEM_PAD)
          // The toast's close button is flush with the edge.
          .pr(toastEl ? 0 : UI.inset)
          .bg(c.chrome)
          .border_t_1()
          .border_color(c.border)
          .items_center()
          .justify_between()
          .gap(10)
          .overflow_hidden();
      const left = () => h_flex().id("sb-left").flex_1().min_w(0).items_center().gap(ITEM_GAP).overflow_hidden();

      if (isProjectHomeOpen(st)) {
        setQaScopeMeta(this._scope, { visible: true });
        return bar()
          .child(left().children(this.homeItems(c, st, allSpaces)))
          .when(toastEl !== null, (el) => el.child(toastEl!));
      }

      const { space: sp, tab } = resolveFocusedTab(f, allSpaces);
      if (!sp || !tab) {
        setQaScopeMeta(this._scope, { visible: toastEl !== null });
        return bar()
          .child(left())
          .when(toastEl !== null, (el) => el.child(toastEl!));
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
          nIcon = bannerModel.kind === "handoff_info" ? "info" : "circle-check-filled";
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
          nIcon = ACTION_ICON.settle;
          const age =
            typeof bmSess?.settledAt === "number"
              ? formatSinceAge(bmSess.settledAt, s.timestampFormat, Date.now())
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
            label: t("common.undo"),
            tooltip: t("sidebar.unsettleThread"),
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
                size: UI.fsSub,
                weight: "medium",
                color: nFg,
                flex: false,
                maxW: 284,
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

      const prItem = (id: string, pr: Partial<TrackedPr>, tooltip: string) => {
        const vis = prVisual(c, pr);
        const url = pr.url;
        return barItem(c, {
          id,
          label: vis.label,
          icon: vis.icon,
          iconColor: vis.color,
          tooltip,
          onClick: url ? (cx) => openExternalUrl(url, cx) : null,
        });
      };
      const prItems = trackedPrs
        .slice(0, 2)
        .map((pr: TrackedPr, i: number) =>
          prItem(
            `sb-pr-${i}`,
            pr,
            pr.number
              ? `${prRepoName(pr)} #${pr.number} · ${prVisual(c, pr).state}\n${pr.title}`
              : `${prRepoName(pr)} ${pr.branch} · ${prVisual(c, pr).state}`
          )
        );
      if (trackedPrs.length > 2) {
        prItems.push(
          barItem(c, {
            id: "sb-pr-more",
            label: `+${trackedPrs.length - 2}`,
            tooltip: trackedPrTooltip(c, trackedPrs.slice(2)),
          })
        );
      }
      if (!trackedPrs.length && info.pr && !info.pr.none) {
        prItems.push(prItem("sb-pr-branch", info.pr, `PR #${info.pr.number}: ${info.pr.title || ""}`));
      }
      // With nothing on the right the branch may take most of the bar; its end tells branches apart.
      const branchMaxW = noticeEl || overlayChip || toastEl ? 160 : 420;

      return bar()
        .child(
          left()
            .child(
              zedInteractive(
                h_flex()
                  .h(UI.btnSmH)
                  .px(ITEM_PAD)
                  .gap(5)
                  .flex_none()
                  .items_center()
                  .text_color(c.muted)
                  .bg(switchOpen ? c.hover : "#00000000")
                  .hover((sh) => sh.bg(c.hover))
                  .when(!switchOpen, (el) => el.tooltip(t("statusbar.switchMachineTip", { host: hostTip || hostName })))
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
                    el.child(
                      svg(I(switchOpen ? "chevron-up" : "chevron-down"))
                        .size(UI.iconXs)
                        .flex_none()
                        .text_color(c.dim)
                    )
                  ),
                {
                  id: "sb-machine-btn",
                  role: "button",
                  label: t("statusbar.switchMachineTip", { host: hostTip || hostName }),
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
                  .px(ITEM_PAD)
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
            .children(prItems)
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
        );
    }, this._scope);
  }

  /** Project home has no thread to move, so the machine is plain text; then the repository and its open PRs. */
  private homeItems(c: ThemePalette, st: KeepState, allSpaces: ReturnType<typeof spaces>): Element[] {
    const proj = findUnifiedProjectByKey(st.ui.projectHomeKey, st, allSpaces);
    if (!proj) return [];
    const binding = proj.bindings.find((b) => b.bindingKey === st.ui.projectHomeBindingKey) || proj.bindings[0];
    const machine = binding?.machine ?? null;
    const items = [
      barItem(c, {
        id: "sb-home-machine",
        label: formatHostLabel(machine),
        icon: machineIcon(machine),
        textColor: c.fg,
        tooltip: localHostTooltip(machine) || undefined,
      }),
    ];
    const { slug, url } = proj.remote || {};
    if (slug) {
      items.push(
        barItem(c, {
          id: "sb-home-remote",
          label: slug,
          icon: "external-link",
          tooltip: url || undefined,
          onClick: url ? (cx) => openExternalUrl(url, cx) : null,
        })
      );
    }
    const prUrls = new Set<string>();
    for (const pr of Object.values(st.prCache || {}) as any[]) {
      if (!pr || pr.none || String(pr.state || "").toUpperCase() !== "OPEN" || !pr.root) continue;
      const prMachine = pr.machine ?? null;
      const root = canonicalComparePath(pr.root, prMachine);
      const ours = proj.bindings.some(
        (b) => (b.machine ?? null) === prMachine && b.root && root === canonicalComparePath(b.root, prMachine)
      );
      const key = String(pr.url || pr.number || "")
        .trim()
        .replace(/\/+$/, "")
        .toLowerCase();
      if (ours && key) prUrls.add(key);
    }
    if (prUrls.size > 0) {
      items.push(
        barItem(c, {
          id: "sb-home-prs",
          label: t("projectHome.openPrsCount", { n: prUrls.size }),
          icon: "git-pull-request",
          tooltip: t("sidebar.pullRequests"),
          onClick: () => openPrsDialog({ projectId: proj.projectId || null }),
        })
      );
    }
    return items;
  }
}
