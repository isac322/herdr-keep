import { View, div, type Context, type Element } from "gpui-kit";
import { h_flex } from "gpui-base";
import { run } from "herdr";
import {
  C,
  t,
  getSettings,
  toggleLeftSidebar,
  closeProjectHome,
  getSideAnim,
  isSidebarHidden,
  titlebarLeftPadding,
  buildShortcutMap,
  zedIconBtn,
  withFrameSnapshot,
} from "../../src/keep_core.ts";

export default class KeepSideHead extends View {
  render(_cx: Context): Element {
    return withFrameSnapshot(() => {
      if (isSidebarHidden()) return div();

      const c = C();
      const quiet = Boolean(getSettings().uxQuietChrome);
      const sideOut = getSideAnim() !== "open";
      const padL = titlebarLeftPadding();
      const shortcut = buildShortcutMap();
      const toggleKey = shortcut("keep-header.toggle_sidebar");
      const prevKey = shortcut("tab.prev");
      const nextKey = shortcut("tab.next");
      const toggleTip = toggleKey ? `${t("sideHead.toggleSidebar")} (${toggleKey})` : t("sideHead.toggleSidebar");
      const prevTip = prevKey ? `${t("sideHead.prevThread")} (${prevKey})` : t("sideHead.prevThread");
      const nextTip = nextKey ? `${t("sideHead.nextThread")} (${nextKey})` : t("sideHead.nextThread");

      return h_flex()
        .size_full()
        .pl(padL)
        .pr(8)
        .items_center()
        .justify_start()
        .bg(c.chrome)
        .overflow_hidden()
        .gap(4)
        .child(
          zedIconBtn(c, {
            id: "side-toggle-btn",
            icon: "sidebar",
            tip: toggleTip,
            quiet,
            onClick: (_e, cx) => toggleLeftSidebar(cx),
          })
        )
        .child(
          h_flex()
            .id("side-head-anim")
            .relative()
            .left(sideOut ? -14 : 0)
            .opacity(sideOut ? 0 : 1)
            .spring("left", { response: 200, damping: 0.92 })
            .transition("opacity", { duration: 140, easing: "ease-out" })
            .gap(2)
            .items_center()
            .child(
              zedIconBtn(c, {
                id: "side-nav-back",
                icon: "chevron-left",
                tip: prevTip,
                quiet,
                onClick: () => {
                  closeProjectHome({ restorePrev: false });
                  run("tab.prev");
                },
              })
            )
            .child(
              zedIconBtn(c, {
                id: "side-nav-fwd",
                icon: "chevron-right",
                tip: nextTip,
                quiet,
                onClick: () => {
                  closeProjectHome({ restorePrev: false });
                  run("tab.next");
                },
              })
            )
        );
    });
  }
}
