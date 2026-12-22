import { View, div, svg, type AsyncContext, type Context, type Element, type Size } from "gpui-kit";
import { h_flex } from "gpui-base";
import { layout, settings as hostSettings } from "herdr";
import type { ViewScope } from "../../src/keep_types.ts";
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
  createViewScope,
  zedTab,
  setQaScopeMeta,
  withFrameSnapshot,
  hostZoom,
} from "../../src/keep_core.ts";

const TABS = [
  { id: "diff", labelKey: "panelHead.changes", icon: "file-diff" },
  { id: "files", labelKey: "panelHead.files", icon: "files" },
  { id: "details", labelKey: "panelHead.details", icon: "info" },
];

export default class KeepPanelHead extends View {
  _scope!: ViewScope | null;
  compact!: boolean;
  /** Laid-out width of the tab strip in authored px; 0 until the first layout. */
  tabsW!: number;

  init(_props: Record<string, any> | undefined, cx: AsyncContext): void {
    this._scope = createViewScope(this, cx, { modName: "keep-panel-head" });
    this.compact = false;
    this.tabsW = 0;
  }

  close(): void | Promise<void> {
    const closing = this._scope?.close();
    this._scope = null;
    return closing;
  }

  render(_cx: Context): Element {
    return withFrameSnapshot(() => {
      if (!isPanelOpen("panel")) {
        setQaScopeMeta(this._scope, { visible: false });
        return div();
      }
      setQaScopeMeta(this._scope, { visible: true });

      const c = C();
      const lTree = layout() as Record<string, any> | null;
      const stackActive = findLayoutNode(lTree?.root || lTree, "panel-body")?.active;
      const activeTab = stackActive || getRememberedRightPanelTab() || getState().ui.rightPanelTab || "diff";
      const panelOut = getPanelAnim() !== "open";
      const activeIdx = Math.max(
        0,
        TABS.findIndex((tItem) => tItem.id === activeTab)
      );
      // Until the strip is measured each tab draws its own underline; after that one bar slides between tabs.
      const sliding = this.tabsW > 0;
      const tabW = this.tabsW / TABS.length;
      const onTabsSize = (sz: Size, c2: Context): void => {
        if (!sz || sz.width <= 0) return;
        const w = sz.width / hostZoom();
        if (Math.abs(w - this.tabsW) < 0.5) return;
        this.tabsW = w;
        c2?.notify?.();
      };
      const onHeadSize = (sz: Size, c2: Context): void => {
        if (!sz || sz.width <= 0) return;
        const zoom = hostZoom();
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
            .child(
              h_flex()
                .id("ph-tabs")
                .relative()
                .flex_1()
                .min_w(0)
                .h_full()
                .items_stretch()
                .on_size_change(onTabsSize)
                .children(
                  TABS.map((tItem) => {
                    const on = activeTab === tItem.id;
                    const tabId = `ph-tab-${tItem.id}`;
                    return zedTab(
                      h_flex()
                        .flex_1()
                        .min_w(0)
                        .overflow_hidden()
                        .h_full()
                        .px(this.compact ? 4 : 8)
                        .gap(this.compact ? 0 : 8)
                        .items_center()
                        .justify_center()
                        .bg(on ? c.raised : c.chrome)
                        .border_b(on && !sliding ? 2 : 0)
                        .border_color(c.accent)
                        .when(this.compact, (el) => el.tooltip(t(tItem.labelKey)))
                        .hover((sh) => {
                          if (!on) sh.bg(c.hover);
                        })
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
                        ),
                      {
                        id: tabId,
                        label: t(tItem.labelKey),
                        selected: on,
                        onClick: (_e, cx) => openRightPanel(tItem.id, cx),
                      }
                    );
                  })
                )
                .when(sliding, (el) =>
                  el.child(
                    div()
                      .id("ph-indicator")
                      .absolute()
                      .bottom(0)
                      .left(activeIdx * tabW)
                      .w(tabW)
                      .h(2)
                      .bg(c.accent)
                      .transition("left", { duration: 180, easing: "ease-out" })
                  )
                )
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
    }, this._scope);
  }
}
