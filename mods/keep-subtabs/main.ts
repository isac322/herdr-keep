import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Color, Context, Element, Size } from "gpui-kit";
import { h_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, focused, settings as hostSettings } from "herdr";
import {
  C,
  I,
  UI,
  t,
  createViewScope,
  zedIconBtn,
  flexTruncateText,
  getState,
  getEffectiveThreadView,
  resolveFocusedTab,
  resolveSubtabChildren,
  showSubAgent,
  detachChild,
  killChild,
} from "../../src/keep_core.ts";
import type { ThemePalette, ViewScope } from "../../src/keep_types.ts";

type SubtabChild = {
  address: string;
  agent?: string;
  branch?: string;
  isCrossProject?: boolean;
  isCrossWorktree?: boolean;
  name?: string;
  projectName?: string;
  status?: string;
  termState?: string;
};

const TRANSPARENT: Color = "#00000000";

function childStatusColor(c: ThemePalette, child: { status?: string } | null | undefined): Color {
  const st = child?.status || "idle";
  if (st === "pending_approval") return c.blocked;
  if (st === "awaiting_input") return c.indigo;
  if (st === "working") return c.working;
  if (st === "failed") return c.error;
  if (st === "completed") return c.done;
  return c.dim;
}

function statusDot(c: ThemePalette, status: string | undefined): Element {
  const st = status || "idle";
  const dotColor = childStatusColor(c, { status: st });
  const isPulsing = st === "working" || st === "pending_approval" || st === "awaiting_input";
  return div()
    .w(10)
    .h(10)
    .flex_none()
    .relative()
    .flex()
    .items_center()
    .justify_center()
    .when(isPulsing, (el) =>
      el.child(div().absolute().inset_0().rounded_full().border_1().border_color(dotColor).opacity(0.45))
    )
    .child(div().w(6).h(6).rounded_full().bg(dotColor));
}

export default class KeepSubtabs extends View {
  _scope!: ViewScope | null;
  scroll!: ScrollHandle | null;
  _lastTabId!: string;
  _lastActiveKey!: string;
  _hoveredChildAddr!: string | null;
  _childWidths!: Record<string, number>;
  _wheelIdx!: number;
  _lastWheelOffsetX!: number;
  _lastWheelDir!: number;
  _lastStepTargetIdx!: number;
  _lastStripWidth!: number;
  _availSlotWidth!: number;
  _lastOverflowSig!: string;
  _cancelWheelRefresh!: (() => void) | null;
  _computeOverflowMetrics!:
    | (() => {
        contW: number;
        viewW: number;
        availW: number;
        boundViewW: number;
        offX: number;
        bounds: Array<{ left: number; right: number }>;
        overflowing: boolean;
        showStepCtrls: boolean;
        showScrollbar: boolean;
        canScrollLeft: boolean;
        canScrollRight: boolean;
        estHidden: number;
        sig: string;
      })
    | null;

  init(_props: Record<string, any> | undefined, cx: AsyncContext): void {
    this._scope = createViewScope(this, cx);
    this.scroll = ScrollHandle.new();
    this._lastTabId = "";
    this._lastActiveKey = "";
    this._hoveredChildAddr = null;
    this._childWidths = {};
    this._wheelIdx = 0;
    this._lastWheelOffsetX = -1;
    this._lastWheelDir = 0;
    this._lastStepTargetIdx = -1;
    this._lastStripWidth = -1;
    this._availSlotWidth = -1;
    this._lastOverflowSig = "";
    this._cancelWheelRefresh = null;
    this._computeOverflowMetrics = null;
  }

  close(): void {
    this._cancelWheelRefresh?.();
    this._cancelWheelRefresh = null;
    this._computeOverflowMetrics = null;
    this._scope?.close();
    this._scope = null;
    this.scroll?.release();
    this.scroll = null;
    this._hoveredChildAddr = null;
    this._childWidths = {};
    this._availSlotWidth = -1;
  }

  render(_cx: Context): Element {
    const c = C();
    const st = getState();
    const f = focused();
    const allSpaces = spaces();
    const { tab } = resolveFocusedTab(f, allSpaces);
    if (!tab) {
      this._hoveredChildAddr = null;
      this._childWidths = {};
      return div().id("keep-subtabs-empty").w_full().h(0);
    }

    const view = getEffectiveThreadView(tab.id, st);
    const children: SubtabChild[] = resolveSubtabChildren(tab.id, st);
    const shownAddr = typeof f?.shown === "string" && f.shown ? f.shown : null;
    if (children.length === 0 && !shownAddr) {
      this._hoveredChildAddr = null;
      this._childWidths = {};
      return div().id("keep-subtabs-empty").w_full().h(0);
    }

    if (tab.id !== this._lastTabId) {
      this._lastTabId = tab.id;
      this._hoveredChildAddr = null;
      this._childWidths = {};
    } else {
      const liveSet = new Set(children.map((ch) => ch.address));
      if (this._hoveredChildAddr && !liveSet.has(this._hoveredChildAddr)) {
        this._hoveredChildAddr = null;
      }
      for (const addr of Object.keys(this._childWidths)) {
        if (!liveSet.has(addr)) delete this._childWidths[addr];
      }
    }

    const activeChildIdx = shownAddr ? children.findIndex((child) => child.address === shownAddr) : -1;
    const activeKey = `${tab.id}::${shownAddr || ""}:${activeChildIdx}`;
    let pendingAutoScrollOffX: number | null = null;
    if (activeKey !== this._lastActiveKey) {
      this._lastActiveKey = activeKey;
      this._wheelIdx = activeChildIdx >= 0 ? activeChildIdx : 0;
      this._lastWheelOffsetX = -1;
      this._lastWheelDir = 0;
      this._lastStepTargetIdx = -1;
      if (activeChildIdx >= 0) {
        pendingAutoScrollOffX = Number(this.scroll?.offset()?.x) || 0;
        this.scroll?.scroll_to_item(activeChildIdx);
      }
    }
    const totalItems = children.length;

    const mainActive = !shownAddr;
    const ownStatus = view?.ownStatus || "idle";
    const allPanes = typeof panes === "function" ? panes() : [];
    const parentPane =
      allPanes.find((p) => p?.tab === tab.id && p.terminal && p.branch) ||
      allPanes.find((p) => p?.tab === tab.id && p.branch) ||
      null;
    const parentBranch =
      parentPane?.branch ||
      (view as Record<string, any> | null)?.branch ||
      (view as Record<string, any> | null)?.git?.branch ||
      (tab as Record<string, any> | null)?.branch ||
      null;

    const computeOverflowMetrics = (overrideContW?: number) => {
      const rawContW = Number(this.scroll?.content_size()?.width) || 0;
      const viewW = Number(this.scroll?.viewport_size()?.width) || 0;
      const availW = this._availSlotWidth > 0 ? this._availSlotWidth : viewW;
      const boundViewW = viewW > 0 ? viewW : availW;
      const offX = Number(this.scroll?.offset()?.x) || 0;
      let measuredTotalW = 0;
      let allMeasured = totalItems > 0;
      for (const ch of children) {
        const w = this._childWidths[ch.address];
        if (typeof w === "number" && w > 0) {
          measuredTotalW += w;
        } else {
          allMeasured = false;
        }
      }
      const contW = allMeasured ? measuredTotalW : Math.max(rawContW, overrideContW || 0);
      const fallbackAvgW = totalItems > 0 && contW > 0 ? contW / totalItems : 0;
      const bounds: Array<{ left: number; right: number }> = [];
      let cursorX = 0;
      for (const ch of children) {
        const w = this._childWidths[ch.address] > 0 ? this._childWidths[ch.address] : fallbackAvgW;
        bounds.push({ left: cursorX, right: cursorX + w });
        cursorX += w;
      }
      const showStepCtrls = contW > availW + 1 && availW > 0 && totalItems > 1;
      const showScrollbar = !showStepCtrls && contW > availW + 1 && availW > 0 && totalItems === 1;
      const overflowing = showStepCtrls || showScrollbar;
      const canScrollLeft = overflowing && offX > 1;
      const canScrollRight = overflowing && offX + boundViewW < contW - 1;
      let estHidden = 0;
      if (overflowing) {
        if (allMeasured) {
          estHidden = bounds.filter((b) => b.right > offX + boundViewW + 2 || b.left < offX - 2).length;
          if (estHidden === 0) estHidden = 1;
        } else if (boundViewW > 0 && contW > 0) {
          estHidden = Math.max(1, totalItems - Math.max(1, Math.floor((boundViewW / contW) * totalItems)));
        }
      }
      const sig = `${showStepCtrls ? 1 : 0}:${showScrollbar ? 1 : 0}:${estHidden}:${canScrollLeft ? 1 : 0}:${canScrollRight ? 1 : 0}`;
      return {
        contW,
        viewW,
        availW,
        boundViewW,
        offX,
        bounds,
        overflowing,
        showStepCtrls,
        showScrollbar,
        canScrollLeft,
        canScrollRight,
        estHidden,
        sig,
      };
    };

    this._computeOverflowMetrics = computeOverflowMetrics;
    const ov = computeOverflowMetrics();
    this._lastOverflowSig = ov.sig;
    if (!ov.overflowing && ov.offX > 1 && totalItems > 0) {
      this.scroll?.scroll_to_item(0);
    }

    const POST_SCROLL_DELAYS_MS = [16, 32, 64, 128, 256, 512] as const;
    const schedulePostScrollRefresh = (
      baselineOffX: number,
      attemptIdx = 0,
      settleOnStop = false,
      seenMovement = false
    ): void => {
      if (!this._scope || attemptIdx >= POST_SCROLL_DELAYS_MS.length) return;
      this._cancelWheelRefresh?.();
      this._cancelWheelRefresh = this._scope.after(POST_SCROLL_DELAYS_MS[attemptIdx], () => {
        this._cancelWheelRefresh = null;
        const nextM = this._computeOverflowMetrics?.();
        if (!nextM) return;
        const sigChanged = nextM.sig !== this._lastOverflowSig;
        if (sigChanged) {
          this._lastOverflowSig = nextM.sig;
          this._scope?.notify();
        }
        const offsetMoved = Math.abs(nextM.offX - baselineOffX) > 0.5;
        const hasMoved = seenMovement || offsetMoved;
        const shouldContinue = settleOnStop ? !hasMoved || offsetMoved : !offsetMoved;
        if (shouldContinue && attemptIdx + 1 < POST_SCROLL_DELAYS_MS.length) {
          schedulePostScrollRefresh(nextM.offX, attemptIdx + 1, settleOnStop, hasMoved);
        }
      });
    };

    if (pendingAutoScrollOffX !== null && (ov.overflowing || totalItems > 1)) {
      schedulePostScrollRefresh(pendingAutoScrollOffX);
    }

    const stepScroll = (dir: number, cxNotify?: Context | null): void => {
      if (!this.scroll || totalItems <= 1) return;
      const m = computeOverflowMetrics();
      if (m.contW > 0 && m.contW <= m.availW + 1) return;
      let nextIdx: number;
      if (m.contW > m.boundViewW + 1 && m.boundViewW > 0) {
        if (dir > 0) {
          let firstClipped = m.bounds.findIndex((b) => b.right > m.offX + m.boundViewW + 2);
          if (firstClipped < 0) firstClipped = totalItems - 1;
          nextIdx =
            this._lastWheelDir === 1 && m.offX === this._lastWheelOffsetX && this._lastStepTargetIdx >= 0
              ? Math.min(totalItems - 1, Math.max(firstClipped, this._lastStepTargetIdx + 1))
              : firstClipped;
        } else {
          let lastClipped = -1;
          for (let i = totalItems - 1; i >= 0; i--) {
            if (m.bounds[i].left < m.offX - 2) {
              lastClipped = i;
              break;
            }
          }
          if (lastClipped < 0) lastClipped = 0;
          nextIdx =
            this._lastWheelDir === -1 && m.offX === this._lastWheelOffsetX && this._lastStepTargetIdx >= 0
              ? Math.max(0, Math.min(lastClipped, this._lastStepTargetIdx - 1))
              : lastClipped;
        }
      } else {
        nextIdx = Math.max(0, Math.min(totalItems - 1, (this._wheelIdx ?? Math.max(0, activeChildIdx)) + dir));
      }
      this._lastWheelOffsetX = m.offX;
      this._lastWheelDir = dir;
      this._lastStepTargetIdx = nextIdx;
      this._wheelIdx = nextIdx;
      this.scroll.scroll_to_item(nextIdx);
      cxNotify?.notify?.();
      schedulePostScrollRefresh(m.offX);
    };

    const notifyIfOverflowChanged = (szWidth: number | null, c2: Context): void => {
      const zoom = Number(hostSettings?.()?.zoom) || 1;
      const nextM = computeOverflowMetrics();
      const widthChanged = szWidth != null && Math.abs(szWidth / zoom - this._lastStripWidth) > 0.5;
      if (szWidth != null && widthChanged) {
        this._lastStripWidth = szWidth / zoom;
      }
      if (widthChanged || nextM.sig !== this._lastOverflowSig) {
        this._lastOverflowSig = nextM.sig;
        c2?.notify?.();
      }
    };

    const onSlotSize = (sz: Size, c2: Context): void => {
      if (!sz || sz.width <= 0) return;
      const zoom = Number(hostSettings?.()?.zoom) || 1;
      const slotLogW = sz.width / zoom;
      const slotChanged = Math.abs(slotLogW - this._availSlotWidth) > 0.5;
      if (slotChanged) {
        this._availSlotWidth = slotLogW;
      }
      const nextM = computeOverflowMetrics();
      if (slotChanged || nextM.sig !== this._lastOverflowSig) {
        this._lastOverflowSig = nextM.sig;
        c2?.notify?.();
      }
    };

    const onStripSize = (sz: Size, c2: Context): void => {
      if (!sz || sz.width <= 0) return;
      notifyIfOverflowChanged(sz.width, c2);
    };

    const mainAnchor = h_flex()
      .id("subtab-main")
      .h_full()
      .px(9)
      .gap(6)
      .flex_none()
      .items_center()
      .bg(mainActive ? c.raised : c.chrome)
      .border_b(2)
      .border_color(mainActive ? c.accent : TRANSPARENT)
      .cursor_pointer()
      .hover((sh) => {
        if (!mainActive) sh.bg(c.hover);
      })
      .on_click(() => showSubAgent(tab.id, null))
      .child(statusDot(c, ownStatus))
      .child(
        flexTruncateText(t("subtabs.parentTab"), {
          size: UI.fsMeta,
          weight: mainActive ? "semibold" : "medium",
          color: mainActive ? c.fg : c.muted,
          flex: false,
          maxW: 120,
        })
      );

    return h_flex()
      .id("keep-subtabs-bar")
      .size_full()
      .px(8)
      .gap(0)
      .items_center()
      .bg(c.chrome)
      .border_b(1)
      .border_color(c.border)
      .child(mainAnchor)
      .child(div().id("subtabs-anchor-divider").flex_none().w(1).h(16).mx(6).bg(c.borderStrong))
      .child(
        h_flex()
          .id("keep-subtabs-strip-slot")
          .flex_1()
          .min_w(0)
          .h_full()
          .items_center()
          .on_size_change(onSlotSize)
          .on_hover((isOver, c2) => {
            if (isOver) notifyIfOverflowChanged(null, c2);
          })
          .child(
            (ov.showScrollbar
              ? h_flex().id("keep-subtabs-strip").overflow_x_scrollbar()
              : h_flex().id("keep-subtabs-strip").overflow_x_scroll()
            )
              .flex_1()
              .min_w(0)
              .h_full()
              .gap(0)
              .items_center()
              .track_scroll(this.scroll!)
              .on_size_change(onStripSize)
              .on_scroll_wheel((ev, c2) => {
                if (!this.scroll || totalItems <= 0) return;
                const dx = Number(ev?.delta?.x) || 0;
                const dy = Number(ev?.delta?.y) || 0;
                const ldx = Number(ev?.delta_lines?.x) || 0;
                const ldy = Number(ev?.delta_lines?.y) || 0;
                const primary = Math.abs(dy) >= Math.abs(dx) ? (dy !== 0 ? dy : ldy) : dx !== 0 ? dx : ldx;
                if (!primary) return;
                const m = computeOverflowMetrics();
                if (Math.abs(dx) > Math.abs(dy) && m.contW > 0) {
                  if (m.overflowing) schedulePostScrollRefresh(m.offX, 0, true);
                  return;
                }
                if (totalItems <= 1) return;
                stepScroll(primary < 0 ? 1 : -1, c2);
              })
              .children(
                children.map((child, idx) => {
                  const isCrossProj = Boolean(child.isCrossProject);
                  const isCrossWt = Boolean(child.isCrossWorktree);
                  const rawCtx = isCrossProj
                    ? child.projectName || t("subtabs.crossProjectTag")
                    : isCrossWt
                      ? child.branch || t("subtabs.crossWorktreeTag")
                      : child.branch && child.branch !== parentBranch
                        ? child.branch
                        : null;
                  const label = child.name || child.agent || child.address;
                  const contextText = rawCtx && rawCtx !== label ? rawCtx : null;
                  const active = shownAddr === child.address;
                  const hovered = this._hoveredChildAddr === child.address;

                  return div()
                    .id(`subtab-slot-${tab.id}::${child.address}`)
                    .flex_none()
                    .h_full()
                    .on_size_change((sz, c2) => {
                      if (!sz || sz.width <= 0) return;
                      const zoom = Number(hostSettings?.()?.zoom) || 1;
                      const wLog = sz.width / zoom;
                      if (Math.abs(wLog - (this._childWidths[child.address] ?? -1)) > 0.5) {
                        this._childWidths[child.address] = wLog;
                        notifyIfOverflowChanged(null, c2);
                      }
                    })
                    .child(
                      h_flex()
                        .id(`subtab-child-${idx}`)
                        .h_full()
                        .px(10)
                        .gap(0)
                        .flex_none()
                        .items_center()
                        .bg(active ? c.raised : c.chrome)
                        .border_b(2)
                        .border_color(active ? c.accent : TRANSPARENT)
                        .cursor_pointer()
                        .hover((sh) => {
                          if (!active) sh.bg(c.hover);
                        })
                        .on_hover((isOver, c2) => {
                          if (isOver) {
                            if (this._hoveredChildAddr !== child.address) {
                              this._hoveredChildAddr = child.address;
                              c2?.notify?.();
                            }
                          } else if (this._hoveredChildAddr === child.address) {
                            this._hoveredChildAddr = null;
                            c2?.notify?.();
                          }
                        })
                        .on_click(() => showSubAgent(tab.id, child.address))
                        .child(
                          h_flex()
                            .gap(6)
                            .items_center()
                            .flex_none()
                            .child(statusDot(c, child.status))
                            .child(
                              flexTruncateText(label, {
                                size: UI.fsMeta,
                                weight: active ? "semibold" : "medium",
                                color: active ? c.fg : c.muted,
                                flex: false,
                                maxW: 138,
                              })
                            )
                            .when(Boolean(contextText), (el) =>
                              el.child(
                                h_flex()
                                  .gap(3)
                                  .items_center()
                                  .flex_none()
                                  .child(
                                    svg(I("git-branch"))
                                      .w(11)
                                      .h(11)
                                      .flex_none()
                                      .text_color(active ? c.muted : c.dim)
                                  )
                                  .child(
                                    flexTruncateText(contextText!, {
                                      size: 11,
                                      weight: "normal",
                                      color: active ? c.muted : c.dim,
                                      flex: false,
                                      maxW: 96,
                                    })
                                  )
                              )
                            )
                        )
                        .child(
                          div()
                            .id(`subtab-actions-reveal-${child.address}`)
                            .flex_none()
                            .min_w(0)
                            .h(18)
                            .w(hovered ? 44 : 0)
                            .opacity(hovered ? 1 : 0)
                            .overflow_hidden()
                            .spring("width", { response: 150, damping: 1 })
                            .transition("opacity", { duration: 110, easing: "ease-out" })
                            .child(
                              h_flex()
                                .id(`subtab-actions-${idx}`)
                                .w(44)
                                .h(18)
                                .pl(6)
                                .flex_none()
                                .items_center()
                                .justify_end()
                                .gap(2)
                                .child(
                                  zedIconBtn(c, {
                                    id: `subtab-detach-${idx}`,
                                    icon: "arrow-up-right",
                                    tip: t("subtabs.detachTip"),
                                    size: 18,
                                    iconSize: 11,
                                    onClick: () => {
                                      if (this._hoveredChildAddr === child.address) {
                                        detachChild(tab.id, child.address);
                                      }
                                    },
                                  })
                                )
                                .child(
                                  zedIconBtn(c, {
                                    id: `subtab-kill-${idx}`,
                                    icon: "x",
                                    tip: t("subtabs.killTip"),
                                    size: 18,
                                    iconSize: 11,
                                    onClick: () => {
                                      if (this._hoveredChildAddr === child.address) {
                                        killChild(tab.id, child.address);
                                      }
                                    },
                                  })
                                )
                            )
                        )
                    );
                })
              )
          )
          .when(ov.showStepCtrls, (el) =>
            el.child(
              h_flex()
                .id("subtabs-overflow-ctrls")
                .flex_none()
                .h_full()
                .items_center()
                .gap(2)
                .child(div().id("subtabs-overflow-divider").flex_none().w(1).h(18).mx(4).bg(c.border))
                .when(ov.estHidden > 0, (e2) =>
                  e2.child(
                    div()
                      .id("subtabs-overflow-count")
                      .flex_none()
                      .h(18)
                      .px(6)
                      .rounded_full()
                      .bg(c.raised)
                      .border_1()
                      .border_color(c.border)
                      .flex()
                      .items_center()
                      .text_size(11)
                      .font_semibold()
                      .text_color(c.muted)
                      .child(`+${ov.estHidden}`)
                  )
                )
                .child(
                  zedIconBtn(c, {
                    id: "subtabs-scroll-left",
                    icon: "chevron-left",
                    tip: t("subtabs.scrollLeftTip"),
                    size: 20,
                    iconSize: 12,
                    quiet: !ov.canScrollLeft,
                    disabled: !ov.canScrollLeft,
                    onClick: (_ev, c2) => {
                      if (computeOverflowMetrics().canScrollLeft) stepScroll(-1, c2);
                      else notifyIfOverflowChanged(null, c2);
                    },
                  })
                )
                .child(
                  zedIconBtn(c, {
                    id: "subtabs-scroll-right",
                    icon: "chevron-right",
                    tip: t("subtabs.scrollRightTip"),
                    size: 20,
                    iconSize: 12,
                    quiet: !ov.canScrollRight,
                    disabled: !ov.canScrollRight,
                    onClick: (_ev, c2) => {
                      if (computeOverflowMetrics().canScrollRight) stepScroll(1, c2);
                      else notifyIfOverflowChanged(null, c2);
                    },
                  })
                )
            )
          )
      );
  }
}
