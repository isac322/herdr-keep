import { View, div, svg, type AsyncContext, type Context, type Element, type Size } from "gpui-kit";
import { h_flex } from "gpui-base";
import { layout, settings as hostSettings } from "herdr";
import {
  C,
  I,
  UI,
  t,
  flexTruncateText,
  getState,
  openRightPanel,
  closeRightPanel,
  isPanelOpen,
  getPanelAnim,
  findLayoutNode,
  getRememberedRightPanelTab,
  zedIconBtn,
  withFrameSnapshot,
} from "../../src/keep_core.ts";

const TABS = [
  { id: "diff", labelKey: "panelHead.changes", icon: "file-diff" },
  { id: "files", labelKey: "panelHead.files", icon: "files" },
  { id: "details", labelKey: "panelHead.details", icon: "info" },
];

export default class KeepPanelHead extends View {
  compact!: boolean;

  init(_props: Record<string, any> | undefined, _cx: AsyncContext): void {
    this.compact = false;
  }

  render(_cx: Context): Element {
    return withFrameSnapshot(() => {
      if (!isPanelOpen("panel")) return div();

      const c = C();
      const lTree = layout() as Record<string, any> | null;
      const stackActive = findLayoutNode(lTree?.root || lTree, "panel-body")?.active;
      const activeTab = stackActive || getRememberedRightPanelTab() || getState().ui.rightPanelTab || "diff";
      const panelOut = getPanelAnim() !== "open";
      const onHeadSize = (sz: Size, c2: Context): void => {
        if (!sz || sz.width <= 0) return;
        const zoom = Number(hostSettings?.()?.zoom) || 1;
        const wLog = sz.width / zoom;
        const nextCompact = wLog < 270;
        if (nextCompact !== this.compact) {
          this.compact = nextCompact;
          c2?.notify?.();
        }
      };

      return div()
        .size_full()
        .min_w(0)
        .bg(c.chrome)
        .overflow_hidden()
        .on_size_change(onHeadSize)
        .child(
          h_flex()
            .id("panel-head-anim")
            .size_full()
            .min_w(0)
            .overflow_hidden()
            .relative()
            .left(panelOut ? 18 : 0)
            .opacity(panelOut ? 0 : 1)
            .spring("left", { response: 200, damping: 0.92 })
            .transition("opacity", { duration: 140, easing: "ease-out" })
            .p(0)
            .gap(0)
            .bg(c.chrome)
            .items_stretch()
            .children(
              TABS.map((tItem) => {
                const on = activeTab === tItem.id;
                return h_flex()
                  .id(`ph-tab-${tItem.id}`)
                  .flex_1()
                  .min_w(0)
                  .overflow_hidden()
                  .h_full()
                  .px(this.compact ? 4 : 8)
                  .gap(this.compact ? 0 : 6)
                  .items_center()
                  .justify_center()
                  .bg(on ? c.raised : c.chrome)
                  .border_b(on ? 2 : 0)
                  .border_color(c.accent)
                  .cursor_pointer()
                  .when(this.compact, (el) => el.tooltip(t(tItem.labelKey)))
                  .hover((sh) => {
                    if (!on) sh.bg(c.hover);
                  })
                  .on_click((_e, cx) => openRightPanel(tItem.id, cx))
                  .child(
                    svg(I(tItem.icon))
                      .w(15)
                      .h(15)
                      .flex_none()
                      .text_color(on ? c.fg : c.muted)
                  )
                  .when(!this.compact, (el) =>
                    el.child(
                      flexTruncateText(t(tItem.labelKey), {
                        size: UI.fsControl,
                        weight: "medium",
                        color: on ? c.fg : c.muted,
                        flex: false,
                      })
                    )
                  );
              })
            )
            .child(
              zedIconBtn(c, {
                id: "ph-close",
                icon: "x",
                tip: t("panelHead.closePanel"),
                flush: true,
                bg: c.raised,
                size: UI.panelHeadH,
                iconSize: 15,
                onClick: (_e, cx) => closeRightPanel(cx),
              })
            )
        );
    });
  }
}
