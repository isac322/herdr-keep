import { View, div, type AsyncContext, type Context, type Element, type Size } from "gpui-kit";
import { h_flex } from "gpui-base";
import { layout } from "herdr";
import type { ViewScope } from "../../src/keep_types.ts";
import {
  ACTION_ICON,
  C,
  UI,
  t,
  estimateTextW,
  getState,
  openRightPanel,
  closeRightPanel,
  isPanelOpen,
  getPanelAnim,
  findLayoutNode,
  getRememberedRightPanelTab,
  zedIconBtn,
  createViewScope,
  zedTabStrip,
  setQaScopeMeta,
  withFrameSnapshot,
  hostZoom,
} from "../../src/keep_core.ts";

const TABS = [
  { id: "diff", labelKey: "panelHead.changes", icon: "file-diff" },
  { id: "files", labelKey: "panelHead.files", icon: ACTION_ICON.showInFiles },
  { id: "details", labelKey: "panelHead.details", icon: "info" },
];

export default class KeepPanelHead extends View {
  _scope!: ViewScope | null;
  compact!: boolean;
  /** Width in authored px; 0 until the first layout. */
  _headW!: number;

  init(_props: Record<string, any> | undefined, cx: AsyncContext): void {
    this._scope = createViewScope(this, cx, { modName: "keep-panel-head" });
    this.compact = false;
    this._headW = 0;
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
      const tabs = TABS.map(({ id, labelKey, icon }) => ({ value: id, id: `ph-tab-${id}`, label: t(labelKey), icon }));
      // The labels, with the padding, icon and gap of each tab, and the close button.
      const fullW =
        tabs.reduce((w, tab) => w + estimateTextW(tab.label, UI.fsControl) * 1.05 + UI.icon + 6 + UI.inset * 2, 0) +
        UI.icon +
        UI.inset * 2;
      const fits = (): boolean => this._headW === 0 || this._headW >= fullW;
      this.compact = !fits();
      const onHeadSize = (sz: Size, c2: Context): void => {
        if (!sz || sz.width <= 0) return;
        this._headW = sz.width / hostZoom();
        if (fits() === this.compact) c2?.notify?.();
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
            .child(
              zedTabStrip(c, {
                tabs,
                current: activeTab,
                onSelect: openRightPanel,
                iconOnly: this.compact,
                trailing: zedIconBtn(c, {
                  id: "ph-close",
                  flush: true,
                  icon: "x",
                  tip: t("panelHead.closePanel"),
                  onClick: (_e, cx) => closeRightPanel(cx),
                }),
              })
            )
        );
    }, this._scope);
  }
}
