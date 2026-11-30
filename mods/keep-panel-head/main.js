import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { layout } from "herdr";
import { C, I, UI, t, flexTruncateText, getState, openRightPanel, closeRightPanel, isPanelOpen, getPanelAnim, findLayoutNode, zedIconBtn } from "./keep_core.js";

const TABS = [
  { id: "diff", labelKey: "panelHead.changes", icon: "file-diff" },
  { id: "files", labelKey: "panelHead.files", icon: "files" },
  { id: "details", labelKey: "panelHead.details", icon: "info" },
];

export default class KeepPanelHead extends View {
  render(_cx) {
    if (!isPanelOpen("panel")) return div();

    const c = C();
    const lTree = layout();
    const stackActive = findLayoutNode(lTree?.root || lTree, "panel-body")?.active;
    const activeTab = stackActive || getState().ui.rightPanelTab || "diff";
    const panelOut = getPanelAnim() !== "open";

    return div()
      .size_full()
      .bg(c.chrome)
      .overflow_hidden()
      .child(
        h_flex()
          .id("panel-head-anim")
          .size_full()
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
                .h_full()
                .px(8)
                .gap(6)
                .items_center()
                .justify_center()
                .bg(on ? c.raised : c.chrome)
                .border_b(on ? 2 : 0)
                .border_color(c.accent)
                .cursor_pointer()
                .hover((sh) => {
                  if (!on) sh.bg(c.hover);
                })
                .on_click((_e, cx) => openRightPanel(tItem.id, cx))
                .child(svg(I(tItem.icon)).w(15).h(15).flex_none().text_color(on ? c.fg : c.muted))
                .child(flexTruncateText(t(tItem.labelKey), { size: UI.fsControl, weight: "medium", color: on ? c.fg : c.muted, flex: false }));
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
  }
}
